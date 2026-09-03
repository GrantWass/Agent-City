import { executionResultSchema, type ExecutionResult } from "../contracts.js";

export interface ParsedExecutionResult {
  value: ExecutionResult | null;
  warning: string | null;
}

export function parseExecutionResult(result: string): ExecutionResult | null {
  return parseExecutionResultDetailed(result).value;
}

export function parseExecutionResultDetailed(result: string): ParsedExecutionResult {
  const marked = result.match(/```agent-result\s*([\s\S]*?)```/i)?.[1];
  if (!marked) {
    return {
      value: null,
      warning: /```agent-result/i.test(result)
        ? "The agent-result block is incomplete or missing its closing fence."
        : null,
    };
  }

  try {
    const parsed = executionResultSchema.safeParse(JSON.parse(marked));
    if (parsed.success) return { value: parsed.data, warning: null };
    return { value: null, warning: `Invalid agent-result: ${parsed.error.issues[0]?.message}` };
  } catch (error) {
    return { value: null, warning: `Invalid agent-result JSON: ${(error as Error).message}` };
  }
}
