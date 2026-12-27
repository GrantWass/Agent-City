import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * AWS spend, read-only, through the local `aws` CLI and whatever profile
 * `aws configure` already set up — no keys are handled here.
 *
 * Two deliberate constraints:
 *   - execFile with a fixed argv[0], never a shell. Nothing an agent says
 *     becomes a command; arguments are built here from typed parameters.
 *   - Every tool returns a short rendered summary rather than the API's JSON.
 *     A month of Cost Explorer grouped by service is ~14k characters of JSON
 *     and about 40 lines of text, and the text is what a small local model can
 *     actually reason over.
 *
 * Cost Explorer bills $0.01 per request, so tools that hit it say so and the
 * defaults are one call each.
 *
 * Project attribution needs the 'project' cost-allocation tag activated in the
 * Billing console. Until then Cost Explorer returns every line untagged (seen
 * live: all spend under `project$` empty despite the tag existing on EC2), so
 * get_aws_cost_by_project falls back to a region-by-service breakdown plus the
 * known region-to-project map, and get_ec2_inventory reports live boxes with
 * their tag values so ownership stays answerable without tags.
 */

const exec = promisify(execFile);

// Cost Explorer is a global endpoint; the CLI's configured region isn't it.
const CE_REGION = "us-east-1";
const TIMEOUT_MS = 60_000;

function text(s) {
  return { content: [{ type: "text", text: String(s) }] };
}

async function aws(args) {
  try {
    const { stdout } = await exec("aws", args, {
      timeout: TIMEOUT_MS,
      maxBuffer: 20 * 1024 * 1024,
    });
    return JSON.parse(stdout || "{}");
  } catch (err) {
    const detail = String(err.stderr || err.message || err).trim();
    if (/could not be found|ENOENT/i.test(detail)) {
      throw new Error("The aws CLI isn't installed or isn't on PATH.");
    }
    if (/ExpiredToken|InvalidClientTokenId|Unable to locate credentials/i.test(detail)) {
      throw new Error("AWS credentials are missing or expired — run `aws configure`.");
    }
    if (/AccessDenied|not authorized/i.test(detail)) {
      throw new Error(
        "This AWS identity lacks Cost Explorer permission (needs ce:GetCostAndUsage)."
      );
    }
    throw new Error(detail.split("\n").slice(-3).join(" ").slice(0, 400));
  }
}

function money(n) {
  const v = Number(n) || 0;
  if (v === 0) return "$0.00";
  if (v < 0.01) return "<$0.01";
  return `$${v.toFixed(2)}`;
}

function isoDay(date) {
  return date.toISOString().slice(0, 10);
}

/** Cost Explorer's End is exclusive, so "today" needs tomorrow's date. */
function windowFor(days) {
  const n = Math.min(Math.max(Number(days) || 30, 1), 365);
  const end = new Date();
  end.setUTCDate(end.getUTCDate() + 1);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - n - 1);
  return { start: isoDay(start), end: isoDay(end), days: n };
}

function validDate(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

/** Sums a Cost Explorer response into [label, amount] pairs, largest first. */
function totalsByGroup(response) {
  const totals = new Map();
  for (const period of response.ResultsByTime ?? []) {
    for (const group of period.Groups ?? []) {
      const label = (group.Keys ?? []).join(" / ") || "(untagged)";
      const amount = Number(
        group.Metrics?.UnblendedCost?.Amount ?? group.Metrics?.BlendedCost?.Amount ?? 0
      );
      totals.set(label, (totals.get(label) ?? 0) + amount);
    }
    // Ungrouped queries put the number on Total instead.
    const flat = Number(period.Total?.UnblendedCost?.Amount ?? 0);
    if (flat) totals.set("Total", (totals.get("Total") ?? 0) + flat);
  }
  return [...totals.entries()].sort((a, b) => b[1] - a[1]);
}

function renderBreakdown(rows, { limit = 15, label = "service" } = {}) {
  const spending = rows.filter(([, amount]) => amount >= 0.005);
  if (!spending.length) return null;
  const total = spending.reduce((sum, [, amount]) => sum + amount, 0);
  const shown = spending.slice(0, limit);
  const rest = spending.slice(limit);
  const lines = shown.map(([name, amount]) => {
    const share = total > 0 ? Math.round((amount / total) * 100) : 0;
    return `  ${money(amount).padStart(9)}  ${String(share).padStart(3)}%  ${name}`;
  });
  if (rest.length) {
    const other = rest.reduce((sum, [, amount]) => sum + amount, 0);
    lines.push(`  ${money(other).padStart(9)}   —    ${rest.length} more ${label}s`);
  }
  return { total, lines: lines.join("\n") };
}

/**
 * Project attribution via the 'project' cost-allocation tag. Costs only flow
 * into tagged groups after the tag is activated in the Billing console, and
 * only for costs incurred after activation; before that lines land in
 * "(untagged)" — when everything is untagged, get_aws_cost_by_project says so
 * and falls back to the region map below instead of pretending.
 *
 * PROJECTS documents who owns what (specs verified live via describe-instances
 * / describe-volumes 2026-09-22), so `list_aws_projects` can answer ownership
 * questions and the agent can spot untagged resources that need a tag.
 * Region hints for the untagged fallback: eu-west-2 is the skeptic box,
 * us-east-2 is the KalshiQuant box (the website-cms database also lives here),
 * us-east-1 is the goal-trigger box (shared data buckets live here too).
 */
const PROJECTS = [
  {
    name: "goal-trigger",
    resources:
      "i-0e4262e7cecfbe1d3 t4g.nano running in us-east-1b with an 8GB gp3 root volume",
    monthly: "~$4",
  },
  {
    name: "KalshiQuant",
    resources:
      "i-03886b305fda0d635 t4g.medium running in us-east-2c with a 16GB gp3 " +
      "volume (no Elastic IP attached); kalshiquant-digest S3 bucket",
    monthly: "~$16",
  },
  {
    name: "skeptic",
    resources:
      "i-092504c9348547b24 t4g.medium running in eu-west-2a with a 50GB gp3 " +
      "root volume (key skeptic-london, SG skeptic-collector-ssh); " +
      "skeptic-collector-storage bucket (eu-west-2, 15GB); " +
      "skeptic-data-343218211140 bucket (us-east-1, 290GB)",
    monthly: "~$22 steady-state (September burn is far higher — CPU burst credits plus S3 egress, see get_aws_costs)",
  },
  {
    name: "website-cms",
    resources:
      "RDS website-cms-db (postgres db.t4g.micro, us-east-2) with GP2 storage and " +
      "backup usage; website-cms-images bucket",
    monthly: "~$14",
  },
  {
    name: "nn",
    resources:
      "DynamoDB tables nn-sessions, nn-leaderboard, nn-submissions, nn-assignments; " +
      "buckets nn-models-public (served via CloudFront E3FRN0ENYN26QW) and " +
      "nn-sessions-data; ECR repos neural-network-backend and manual-nn-lambda",
    monthly: "~$0.65 plus most S3 data-transfer egress",
  },
  {
    name: "travel-map",
    resources:
      "HTTP API travel-map-server-API; secret rds-db-credentials/travel-map/grantwass/...",
    monthly: "~$0.35",
  },
  {
    name: "ultron",
    resources: "secret ultron/dashboard/production; bucket ultron-recordings (empty)",
    monthly: "~$0.20",
  },
  {
    name: "weather",
    resources: "bucket weather-data-grant (21MB)",
    monthly: "~$0",
  },
];

const server = new McpServer({ name: "aws-cost", version: "0.4.0" });

server.tool(
  "get_aws_costs",
  "Total AWS spend for a recent period, broken down by service. Use this for " +
    "questions like 'what am I spending on AWS' or 'what does my cloud cost'. " +
    "Each call costs $0.01 in Cost Explorer charges.",
  {
    days: z.number().optional().describe("How many days back to look (default 30, max 365)"),
    granularity: z
      .enum(["DAILY", "MONTHLY"])
      .optional()
      .describe("MONTHLY (default) or DAILY for a day-by-day trend"),
  },
  async ({ days, granularity }) => {
    const { start, end, days: span } = windowFor(days);
    try {
      const response = await aws([
        "ce",
        "get-cost-and-usage",
        "--time-period",
        `Start=${start},End=${end}`,
        "--granularity",
        granularity === "DAILY" ? "DAILY" : "MONTHLY",
        "--metrics",
        "UnblendedCost",
        "--group-by",
        "Type=DIMENSION,Key=SERVICE",
        "--region",
        CE_REGION,
      ]);

      const breakdown = renderBreakdown(totalsByGroup(response));
      if (!breakdown) return text(`No AWS charges over $0.01 between ${start} and ${end}.`);
      return text(
        `AWS spend ${start} to ${end} (${span} days): ${money(breakdown.total)}\n\n` +
          `By service:\n${breakdown.lines}`
      );
    } catch (err) {
      return text(`Could not read AWS costs: ${err.message}`);
    }
  }
);

server.tool(
  "get_compute_costs",
  "AWS spend on compute only — EC2, Lambda, Fargate/ECS, EKS, Batch and Lightsail — " +
    "broken down by service. Use this when asked specifically about compute rather " +
    "than the whole bill. Each call costs $0.01 in Cost Explorer charges.",
  {
    days: z.number().optional().describe("How many days back to look (default 30, max 365)"),
  },
  async ({ days }) => {
    const { start, end, days: span } = windowFor(days);
    // Matched on the service dimension so the filter happens server-side and the
    // response stays small; these are the billing names, not the product names.
    const COMPUTE_SERVICES = [
      "Amazon Elastic Compute Cloud - Compute",
      "EC2 - Other",
      "Amazon Elastic Container Service",
      "Amazon Elastic Container Service for Kubernetes",
      "Amazon Elastic Kubernetes Service",
      "AWS Lambda",
      "AWS Batch",
      "Amazon Lightsail",
      "AWS Fargate",
    ];
    try {
      const response = await aws([
        "ce",
        "get-cost-and-usage",
        "--time-period",
        `Start=${start},End=${end}`,
        "--granularity",
        "MONTHLY",
        "--metrics",
        "UnblendedCost",
        "--group-by",
        "Type=DIMENSION,Key=SERVICE",
        "--filter",
        JSON.stringify({ Dimensions: { Key: "SERVICE", Values: COMPUTE_SERVICES } }),
        "--region",
        CE_REGION,
      ]);

      const breakdown = renderBreakdown(totalsByGroup(response));
      if (!breakdown) {
        return text(
          `No compute charges over $0.01 between ${start} and ${end}. ` +
            `Use get_aws_costs to see the whole bill.`
        );
      }
      return text(
        `AWS compute spend ${start} to ${end} (${span} days): ${money(breakdown.total)}\n\n` +
          `By service:\n${breakdown.lines}`
      );
    } catch (err) {
      return text(`Could not read AWS compute costs: ${err.message}`);
    }
  }
);

server.tool(
  "compare_aws_months",
  "Compare this month's AWS spend against last month's, by service, to show what " +
    "went up or down. Use this to answer 'is my bill growing' or 'what changed'. " +
    "Each call costs $0.01 in Cost Explorer charges.",
  {},
  async () => {
    const now = new Date();
    const startOfThis = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const startOfLast = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const tomorrow = new Date(now);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);

    try {
      const response = await aws([
        "ce",
        "get-cost-and-usage",
        "--time-period",
        `Start=${isoDay(startOfLast)},End=${isoDay(tomorrow)}`,
        "--granularity",
        "MONTHLY",
        "--metrics",
        "UnblendedCost",
        "--group-by",
        "Type=DIMENSION,Key=SERVICE",
        "--region",
        CE_REGION,
      ]);

      const periods = response.ResultsByTime ?? [];
      const sums = periods.map((period) => {
        const map = new Map();
        for (const group of period.Groups ?? []) {
          map.set(
            (group.Keys ?? []).join(" / "),
            Number(group.Metrics?.UnblendedCost?.Amount ?? 0)
          );
        }
        return { start: period.TimePeriod?.Start, map };
      });
      if (sums.length < 2) return text("Not enough history yet to compare two months.");

      const previous = sums[0];
      const current = sums[sums.length - 1];
      const names = new Set([...previous.map.keys(), ...current.map.keys()]);
      const deltas = [...names]
        .map((name) => ({
          name,
          before: previous.map.get(name) ?? 0,
          after: current.map.get(name) ?? 0,
        }))
        .map((row) => ({ ...row, delta: row.after - row.before }))
        .filter((row) => Math.abs(row.delta) >= 0.01)
        .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
        .slice(0, 12);

      const totalBefore = [...previous.map.values()].reduce((s, n) => s + n, 0);
      const totalAfter = [...current.map.values()].reduce((s, n) => s + n, 0);

      const header =
        `${previous.start}: ${money(totalBefore)} → ${current.start}: ${money(totalAfter)} ` +
        `(month to date, ${totalAfter >= totalBefore ? "+" : "−"}${money(Math.abs(totalAfter - totalBefore))})`;

      if (!deltas.length) return text(`${header}\n\nNo service moved by more than $0.01.`);
      const lines = deltas.map(
        (row) =>
          `  ${(row.delta > 0 ? "+" : "−") + money(Math.abs(row.delta)).slice(1)}`.padEnd(12) +
          `${row.name} (${money(row.before)} → ${money(row.after)})`
      );
      return text(
        `${header}\n\nBiggest changes:\n${lines.join("\n")}\n\n` +
          `Note: the current month is partial, so a drop may just mean the month is young.`
      );
    } catch (err) {
      return text(`Could not compare AWS months: ${err.message}`);
    }
  }
);

server.tool(
  "get_cost_for_period",
  "AWS spend between two explicit dates, by service. Use this when asked about a " +
    "specific month or date range rather than a rolling window. Each call costs " +
    "$0.01 in Cost Explorer charges.",
  {
    start: z.string().describe("First day, inclusive, as YYYY-MM-DD"),
    end: z.string().describe("Last day, exclusive, as YYYY-MM-DD"),
  },
  async ({ start, end }) => {
    if (!validDate(start) || !validDate(end)) {
      return text("Dates must look like YYYY-MM-DD.");
    }
    if (start >= end) return text("The start date has to fall before the end date.");
    try {
      const response = await aws([
        "ce",
        "get-cost-and-usage",
        "--time-period",
        `Start=${start},End=${end}`,
        "--granularity",
        "MONTHLY",
        "--metrics",
        "UnblendedCost",
        "--group-by",
        "Type=DIMENSION,Key=SERVICE",
        "--region",
        CE_REGION,
      ]);
      const breakdown = renderBreakdown(totalsByGroup(response));
      if (!breakdown) return text(`No AWS charges over $0.01 between ${start} and ${end}.`);
      return text(
        `AWS spend ${start} to ${end}: ${money(breakdown.total)}\n\nBy service:\n${breakdown.lines}`
      );
    } catch (err) {
      return text(`Could not read AWS costs: ${err.message}`);
    }
  }
);

server.tool(
  "whoami_aws",
  "Which AWS account and region the cost tools are reading from. Use this to check " +
    "the setup is working, or to confirm which account the numbers describe. Free.",
  {},
  async () => {
    try {
      const identity = await aws(["sts", "get-caller-identity"]);
      const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "(default)";
      return text(`AWS account ${identity.Account}\nIdentity: ${identity.Arn}\nRegion: ${region}`);
    } catch (err) {
      return text(`Could not reach AWS: ${err.message}`);
    }
  }
);

server.tool(
  "list_aws_projects",
  "Which project owns which AWS resource — instances, buckets, databases, " +
    "secrets — with rough monthly cost per project. Read this first when asked " +
    "'what is X costing me' or when attributing a charge to a project. Free.",
  {},
  async () => {
    const lines = PROJECTS.map(
      (p) => `${p.name} (~${p.monthly}/mo)\n    ${p.resources}`
    );
    return text(
      "Known projects and their AWS resources:\n\n" + lines.join("\n")
    );
  }
);

/** Rough region-to-project map used only while the cost-allocation tag is off. */
const REGION_PROJECT_HINT = {
  "eu-west-2": "skeptic box + collector bucket",
  "us-east-2": "mostly KalshiQuant (website-cms database also here)",
  "us-east-1": "mostly goal-trigger (shared data buckets also here)",
};

/** Friendly names for the services worth drilling into by usage type. */
const SERVICE_VALUES = {
  "ec2-compute": "Amazon Elastic Compute Cloud - Compute",
  "ec2-other": "EC2 - Other",
  s3: "Amazon Simple Storage Service",
  vpc: "Amazon Virtual Private Cloud",
  rds: "Amazon Relational Database Service",
  lambda: "AWS Lambda",
  "api-gateway": "Amazon API Gateway",
  secrets: "AWS Secrets Manager",
  ecr: "Amazon EC2 Container Registry (ECR)",
  dynamodb: "Amazon DynamoDB",
};

server.tool(
  "get_aws_cost_by_project",
  "AWS spend attributed to each project (goal-trigger, KalshiQuant, skeptic, " +
    "website-cms, nn, travel-map, ultron, weather), with the top services inside " +
    "each project. Uses the 'project' cost-allocation tag, which must be " +
    "activated in the Billing console — while everything reports '(untagged)' " +
    "this falls back to a region-by-service breakdown with the known " +
    "region-to-project map so the call still answers. One Cost Explorer call " +
    "when tags work, two while they don't ($0.01 each).",
  {
    days: z.number().optional().describe("How many days back to look (default 30, max 365)"),
  },
  async ({ days }) => {
    const { start, end, days: span } = windowFor(days);
    const base = [
      "ce",
      "get-cost-and-usage",
      "--time-period",
      `Start=${start},End=${end}`,
      "--granularity",
      "MONTHLY",
      "--metrics",
      "UnblendedCost",
    ];
    try {
      const response = await aws([
        ...base,
        "--group-by",
        // Cost Explorer allows at most two group-by dimensions per call; the
        // allocation tag plus service is the pair that answers project questions.
        "Type=TAG,Key=project Type=DIMENSION,Key=SERVICE",
        "--region",
        CE_REGION,
      ]);

      const projects = new Map();
      let total = 0;
      let tagged = 0;
      for (const period of response.ResultsByTime ?? []) {
        for (const group of period.Groups ?? []) {
          const [taggedKey = "", service = "(unknown)"] = group.Keys ?? [];
          // Tag keys arrive as "project$value"; an empty value means the line is
          // untagged or predates cost-allocation-tag activation.
          const raw = taggedKey.startsWith("project$") ? taggedKey.slice("project$".length) : "";
          const project = raw || "(untagged)";
          const amount = Number(
            group.Metrics?.UnblendedCost?.Amount ??
              group.Metrics?.BlendedCost?.Amount ??
              0
          );
          if (amount < 0.005) continue;
          total += amount;
          if (raw) tagged += amount;
          if (!projects.has(project)) projects.set(project, new Map());
          const services = projects.get(project);
          services.set(service, (services.get(service) ?? 0) + amount);
        }
      }

      if (total < 0.005) return text(`No AWS charges over $0.01 between ${start} and ${end}.`);

      if (tagged >= 0.005) {
        const blocks = [...projects.entries()]
          .map(([name, services]) => ({ name, total: [...services.values()].reduce((s, n) => s + n, 0), services }))
          .sort((a, b) => b.total - a.total);

        const lines = blocks.map(({ name, total: pt, services }) => {
          const head =
            `  ${money(pt).padStart(9)}  ${String(Math.round((pt / total) * 100)).padStart(3)}%  ${name}`;
          const top = [...services.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
          const detail = top
            .map(([svc, amt]) => `    ${money(amt).padStart(9)}      ${svc}`)
            .join("\n");
          const rest = [...services.values()].sort((a, b) => b - a).slice(3);
          const more = rest.length
            ? `\n    ${money(rest.reduce((s, n) => s + n, 0)).padStart(9)}      ${rest.length} more services`
            : "";
          return `${head}\n${detail}${more}`;
        });

        const untagged = projects.get("(untagged)");
        const note = untagged
          ? `\n\n'(untagged)' is spend before the cost-allocation tag was activated ` +
            `(or on untagged resources); it shrinks going forward. Use list_aws_projects ` +
            `for ownership details.`
          : "";
        return text(
          `AWS spend by project, ${start} to ${end} (${span} days): ${money(total)}\n\n` +
            `${lines.join("\n")}${note}`
        );
      }

      // Tag is not activated: every line is untagged, so per-project numbers
      // would be fiction. Fall back to region-by-service, which locates the
      // spend well enough to attribute via REGION_PROJECT_HINT.
      const regional = await aws([
        ...base,
        "--group-by",
        "Type=DIMENSION,Key=REGION Type=DIMENSION,Key=SERVICE",
        "--region",
        CE_REGION,
      ]);
      const regions = new Map();
      for (const period of regional.ResultsByTime ?? []) {
        for (const group of period.Groups ?? []) {
          const [region = "(unknown)", service = "(unknown)"] = group.Keys ?? [];
          const amount = Number(group.Metrics?.UnblendedCost?.Amount ?? 0);
          if (amount < 0.005 || region === "(unknown)") continue;
          if (!regions.has(region)) regions.set(region, new Map());
          const services = regions.get(region);
          services.set(service, (services.get(service) ?? 0) + amount);
        }
      }
      const blocks = [...regions.entries()]
        .map(([name, services]) => ({ name, total: [...services.values()].reduce((s, n) => s + n, 0), services }))
        .sort((a, b) => b.total - a.total);
      const lines = blocks.map(({ name, total: rt, services }) => {
        const hint = REGION_PROJECT_HINT[name] ? `  — ${REGION_PROJECT_HINT[name]}` : "";
        const head =
          `  ${money(rt).padStart(9)}  ${String(Math.round((rt / total) * 100)).padStart(3)}%  ${name}${hint}`;
        const top = [...services.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
        const detail = top
          .map(([svc, amt]) => `    ${money(amt).padStart(9)}      ${svc}`)
          .join("\n");
        return `${head}\n${detail}`;
      });
      return text(
        `The 'project' cost-allocation tag is not activated, so Cost Explorer ` +
          `reports ${money(total)} as '(untagged)' and per-project numbers are unavailable. ` +
          `Activate it under Billing → Cost allocation tags → 'project' (tagged lines ` +
          `appear for costs incurred after activation). Meanwhile, spend by region ` +
          `${start} to ${end} (${span} days):\n\n${lines.join("\n")}\n\n` +
          `Regions map to projects per the hints above; use get_ec2_inventory for ` +
          `the live boxes behind the compute lines.`
      );
    } catch (err) {
      return text(`Could not read AWS costs: ${err.message}`);
    }
  }
);

server.tool(
  "get_service_usage_breakdown",
  "Drill into one AWS service to see which usage types drive its cost — CPU " +
    "burst credits vs EBS volumes on EC2, or data-transfer vs requests vs " +
    "storage on S3. Use this when a service total looks wrong and you need the " +
    "'what exactly' before the fix. Each call costs $0.01 in Cost Explorer charges.",
  {
    service: z
      .enum(Object.keys(SERVICE_VALUES))
      .describe("Which service to drill into"),
    days: z.number().optional().describe("How many days back to look (default 30, max 365)"),
  },
  async ({ service, days }) => {
    const { start, end, days: span } = windowFor(days);
    try {
      const response = await aws([
        "ce",
        "get-cost-and-usage",
        "--time-period",
        `Start=${start},End=${end}`,
        "--granularity",
        "MONTHLY",
        "--metrics",
        "UnblendedCost",
        "--group-by",
        "Type=DIMENSION,Key=USAGE_TYPE",
        "--filter",
        JSON.stringify({ Dimensions: { Key: "SERVICE", Values: [SERVICE_VALUES[service]] } }),
        "--region",
        CE_REGION,
      ]);
      const breakdown = renderBreakdown(totalsByGroup(response), { label: "usage type" });
      if (!breakdown) {
        return text(`No ${service} charges over $0.01 between ${start} and ${end}.`);
      }
      return text(
        `${SERVICE_VALUES[service]} usage ${start} to ${end} (${span} days): ${money(breakdown.total)}\n\n` +
          `By usage type:\n${breakdown.lines}`
      );
    } catch (err) {
      return text(`Could not read ${service} usage: ${err.message}`);
    }
  }
);

server.tool(
  "get_ec2_inventory",
  "Live EC2 truth without cost tags: every instance and volume across the three " +
    "regions in use, with type, state, IPs, sizes, and project tags. Use this to " +
    "attribute compute spend (which box is what) and to check the PROJECTS docs " +
    "in list_aws_projects are still accurate. Free — no Cost Explorer call.",
  {},
  async () => {
    const regions = ["us-east-1", "us-east-2", "eu-west-2"];
    const tagVal = (tags, key) => (tags ?? []).find((t) => t.Key === key)?.Value ?? "";
    // The skeptic box's live project tag predates the rename and still carries
    // the old shared value; fold by substring so its history stays attributed.
    const projectOf = (tags) => {
      const raw = tagVal(tags, "project");
      if (!raw) return "(untagged)";
      if (raw === "goal-trigger" || raw === "KalshiQuant") return raw;
      if (raw.toLowerCase().includes("skeptic")) return "skeptic";
      return raw;
    };
    const blocks = [];
    for (const region of regions) {
      let instances;
      let volumes;
      try {
        [instances, volumes] = await Promise.all([
          aws(["ec2", "describe-instances", "--region", region, "--query", "Reservations[].Instances[].[InstanceId,State.Name,InstanceType,Placement.AvailabilityZone,PublicIpAddress,Tags]", "--output", "json"]),
          aws(["ec2", "describe-volumes", "--region", region, "--query", "Volumes[].[VolumeId,Size,VolumeType,State,Attachments[0].InstanceId,Tags]", "--output", "json"]),
        ]);
      } catch (err) {
        blocks.push(`${region}: could not inventory (${err.message})`);
        continue;
      }
      const lines = [`${region}:`];
      for (const [id, state, type, az, ip, tags] of instances.flat()) {
        lines.push(
          `  ${id} ${type} ${state} in ${az} ip=${ip ?? "none"} project=${projectOf(tags)} name=${tagVal(tags, "Name") || "—"}`
        );
      }
      for (const [id, size, vtype, state, attached, tags] of volumes.flat()) {
        lines.push(
          `  ${id} ${size}GB ${vtype} ${state} on ${attached ?? "unattached"} project=${projectOf(tags)}`
        );
      }
      if (lines.length === 1) lines.push("  (no instances or volumes)");
      blocks.push(lines.join("\n"));
    }
    return text(blocks.join("\n\n"));
  }
);

await server.connect(new StdioServerTransport());
