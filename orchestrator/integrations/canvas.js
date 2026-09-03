import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const BASE = (process.env.CANVAS_BASE_URL ?? "").replace(/\/$/, "");
const TOKEN = process.env.CANVAS_API_TOKEN ?? "";

async function canvas(path, params = {}) {
  if (!BASE || !TOKEN) {
    throw new Error("CANVAS_BASE_URL / CANVAS_API_TOKEN not configured in orchestrator/.env");
  }
  const url = new URL(`${BASE}/api/v1${path}`);
  url.searchParams.set("per_page", "50");
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (!res.ok) {
    throw new Error(`Canvas API ${path} failed: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

function text(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 1) }] };
}

function fmtAssignment(a) {
  return {
    name: a.name,
    due_at: a.due_at,
    points: a.points_possible,
    course_id: a.course_id,
    url: a.html_url,
    submitted: a.has_submitted_submissions ?? undefined,
  };
}

const server = new McpServer({ name: "canvas", version: "0.1.0" });

server.tool(
  "list_courses",
  "List the user's active Canvas courses (id, name, term). Courses from past semesters " +
    "often remain 'active' — pick courses by term (e.g. 'Fall 2026'), not by active status.",
  {},
  async () => {
    const courses = await canvas("/courses", { enrollment_state: "active", include: "term" });
    return text(
      courses.map((c) => ({
        id: c.id,
        name: (c.name ?? c.course_code ?? "").trim(),
        term: c.term?.name,
        started_at: c.start_at,
      }))
    );
  }
);

server.tool(
  "get_upcoming_assignments",
  "The user's upcoming Canvas events/assignments (next ~2 weeks across all courses).",
  {},
  async () => {
    const events = await canvas("/users/self/upcoming_events");
    return text(
      events.map((e) => ({
        title: e.title,
        due_at: e.assignment?.due_at ?? e.start_at,
        points: e.assignment?.points_possible,
        course: e.context_name,
        url: e.html_url,
      }))
    );
  }
);

server.tool(
  "get_missing_submissions",
  "Past-due Canvas assignments the user has not submitted.",
  {},
  async () => {
    const missing = await canvas("/users/self/missing_submissions");
    return text(missing.map(fmtAssignment));
  }
);

server.tool(
  "get_course_assignments",
  "Assignments for one Canvas course. Optional bucket filters by status.",
  {
    course_id: z.number().describe("Canvas course id (from list_courses)"),
    bucket: z
      .enum(["upcoming", "past", "overdue", "undated", "unsubmitted", "future"])
      .optional()
      .describe("Filter, e.g. 'upcoming' or 'unsubmitted'"),
  },
  async ({ course_id, bucket }) => {
    const assignments = await canvas(`/courses/${course_id}/assignments`, {
      bucket,
      order_by: "due_at",
    });
    return text(assignments.map(fmtAssignment));
  }
);

await server.connect(new StdioServerTransport());
