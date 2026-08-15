import { describe, expect, it } from "vitest";
import { isDestructive } from "../src/approvals.js";
import {
  envelopeFromText,
  executionResultSchema,
  renderTaskEnvelope,
  taskSubmissionSchema,
} from "../src/contracts.js";
import { parseExecutionResult, parseExecutionResultDetailed } from "../src/agents.js";
import cases from "../evals/cases.json" with { type: "json" };

describe("agent contract evaluations", () => {
  it("keeps a representative regression catalog", () => {
    expect(cases.length).toBeGreaterThanOrEqual(15);
    expect(new Set(cases.map((item) => item.id)).size).toBe(cases.length);
    expect(new Set(cases.map((item) => item.category)).size).toBeGreaterThanOrEqual(8);
    for (const item of cases) {
      expect(item.prompt.length).toBeGreaterThan(10);
      expect(item.success.length).toBeGreaterThan(10);
    }
  });
  it("renders acceptance criteria and constraints as an explicit task contract", () => {
    const envelope = envelopeFromText("Repair the queue", {
      constraints: ["Do not edit secrets"],
      acceptanceCriteria: ["Queued work survives restart"],
    });
    const prompt = renderTaskEnvelope(envelope);
    expect(prompt).toContain("Constraints:\n- Do not edit secrets");
    expect(prompt).toContain("Acceptance criteria:\n- Queued work survives restart");
  });

  it("rejects empty and oversized-invalid task submissions", () => {
    expect(taskSubmissionSchema.safeParse({ task: "" }).success).toBe(false);
    expect(taskSubmissionSchema.safeParse({ task: "do it", maxAttempts: 20 }).success).toBe(false);
  });

  it("accepts a versioned structured handoff", () => {
    const output = `Done.\n\n\`\`\`agent-result\n${JSON.stringify({
      version: 1,
      summary: "Implemented and verified",
      status: "completed",
      artifacts: [{ kind: "file", label: "change", value: "src/jobs.ts" }],
      proposedActions: [{ type: "todo", text: "Monitor retries" }],
      evidence: ["tests pass"],
    })}\n\`\`\``;
    const result = parseExecutionResult(output);
    expect(result?.summary).toBe("Implemented and verified");
    expect(result?.proposedActions[0]?.type).toBe("todo");
    expect(executionResultSchema.safeParse(result).success).toBe(true);
  });

  it("surfaces malformed structured output instead of silently ignoring it", () => {
    const malformed = parseExecutionResultDetailed(
      '```agent-result\n{"version":1,"summary":42}\n```'
    );
    expect(malformed.value).toBeNull();
    expect(malformed.warning).toMatch(/Invalid agent-result/);
  });

  it("places external side effects behind approval by default", () => {
    for (const tool of ["send_email", "deploy_site", "browser_click", "execute_command", "merge_pr"]) {
      expect(isDestructive(tool), tool).toBe(true);
    }
    for (const tool of ["read_file", "search_web", "list_todos", "activity_log"]) {
      expect(isDestructive(tool), tool).toBe(false);
    }
  });
});
