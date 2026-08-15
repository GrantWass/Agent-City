import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import {
  createFinding,
  linkTheme,
  listThemes,
  implementationPrompt,
  parseFindingResult,
  renderFinding,
} from "../src/findings.js";

beforeEach(() => {
  db.prepare(`DELETE FROM theme_findings`).run();
  db.prepare(`DELETE FROM themes`).run();
  db.prepare(`DELETE FROM findings`).run();
});

const payload = {
  kind: "bug" as const,
  title: "Scheduler skips DST slot",
  summary: "A local-time transition is skipped.",
  evidence: "Reproduced with the cron unit test.",
  acceptanceCriteria: "The new DST regression test passes.",
  confidence: 0.9,
  autoEligible: true,
};

describe("finding handoff", () => {
  it("parses the investigator's fenced JSON contract", () => {
    const parsed = parseFindingResult(`notes\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``);
    expect(parsed).toMatchObject(payload);
  });

  it("rejects prose and explicit no-finding results", () => {
    expect(parseFindingResult("Nothing useful today.")).toBeNull();
    expect(parseFindingResult(JSON.stringify({ kind: "none" }))).toBeNull();
  });

  it("promotes a recurring theme after three distinct findings", () => {
    for (let i = 1; i <= 3; i++) {
      const finding = createFinding(
        { ...payload, title: `${payload.title} ${i}` },
        { routineId: null, sourceTaskId: i, investigatorAgentId: "claude" }
      );
      linkTheme("Timezone assumptions", "Scheduling is sensitive to local time.", finding.id);
    }
    expect(listThemes()[0]).toMatchObject({ occurrence_count: 3, status: "established" });
  });
});

describe("the handoff to the implementer", () => {
  const finding = {
    id: 7,
    kind: "bug",
    title: "Kelly denominator is wrong for NO",
    summary: "NO sizing uses the YES formula.",
    evidence: "decision_engine.py:159",
    reproduction: "side='NO', p=0.8",
    hypothesis: "Swap the denominator.",
    acceptance_criteria: "NO sizing divides by p.",
    risks: "Changes size on every NO trade.",
    non_goals: "Not touching KELLY_FRACTION.",
  } as Parameters<typeof implementationPrompt>[0];

  it("names the project's validation commands so 'validated' means one thing", () => {
    // Left to "run relevant validation", one implementer ran tsc, one ran pytest,
    // and one found pytest missing and hand-traced instead.
    const prompt = implementationPrompt(finding, ["pytest -q", "ruff check ."]);
    expect(prompt).toContain("pytest -q");
    expect(prompt).toContain("ruff check .");
    expect(prompt).toMatch(/every one of them\s*\nmust run/);
  });

  it("asks for the repo's own checks when the project defines none", () => {
    const prompt = implementationPrompt(finding, []);
    expect(prompt).toContain("state exactly which you ran");
  });

  it("carries the finding for the PR without the orchestration boilerplate", () => {
    const details = renderFinding(finding);
    expect(details).toContain("decision_engine.py:159");
    expect(details).toContain("Not touching KELLY_FRACTION.");
    expect(details).not.toContain("Independently verify");
    expect(details).not.toContain("clean workspace");
  });
});
