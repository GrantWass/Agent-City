import { z } from "zod";

/** Every environment variable the orchestrator reads, validated once at
 * startup. Modules import `env` instead of touching process.env, so a bad
 * value fails fast with a named error instead of surfacing as a NaN port or
 * a silently malformed URL hours later.
 *
 * dotenv is loaded HERE, not by callers: ES module imports are hoisted, so a
 * `import "dotenv/config"` elsewhere would race this module's evaluation.
 * Tests never load .env — the harness deletes DEEPSEEK_API_KEY before any
 * module evaluates, and a dotenv reload would quietly put it back.
 *
 * Runtime policy flags (NODE_ENV, ALLOW_CLI_MODEL_TESTS, AGENT_TEST_BACKEND)
 * stay as raw process.env reads — they gate behavior per call, not config. */
if (process.env.NODE_ENV !== "test") {
  await import("dotenv/config");
}
const envSchema_ = z.object({
  AGENT_DB: z.string().optional(),
  AGENT_WORKTREE_ROOT: z.string().optional(),
  PORT: z.coerce.number().int().positive().default(3001),
  HOST: z.string().default("127.0.0.1"),
  CORS_ORIGINS: z.string().default("http://localhost:5173,http://127.0.0.1:5173"),
  API_TOKEN: z.string().min(24).optional(),
  OLLAMA_HOST: z.string().url().default("http://localhost:11434"),
  OLLAMA_NUM_CTX: z.coerce.number().int().positive().default(16384),
  DEEPSEEK_BASE_URL: z.string().url().default("https://api.deepseek.com"),
  DEEPSEEK_API_KEY: z.string().optional(),
  MAX_CLOUD_CONCURRENCY: z.coerce.number().int().min(1).default(5),
  RETENTION_DAYS: z.coerce.number().int().min(7).max(3650).default(180),
  BROWSER_CDP_URL: z.string().url().default("http://localhost:9222"),
  NTFY_SERVER: z.string().url().default("https://ntfy.sh"),
  NTFY_TOPIC: z.string().optional(),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_ALLOWED_USER_ID: z.coerce.number().int().optional(),
  TELEGRAM_BRIEFING_SCHEDULE: z.string().optional(),
  DISCORD_BOT_TOKEN: z.string().optional(),
  REDDIT_CLIENT_ID: z.string().optional(),
  REDDIT_CLIENT_SECRET: z.string().optional(),
  REDDIT_USERNAME: z.string().optional(),
  REDDIT_PASSWORD: z.string().optional(),
  ROUTINES_DISABLED: z.string().optional(),
}).superRefine((value, context) => {
  if (!["127.0.0.1", "localhost", "::1"].includes(value.HOST) && !value.API_TOKEN) {
    context.addIssue({
      code: "custom",
      path: ["API_TOKEN"],
      message: "API_TOKEN is required when HOST is not loopback",
    });
  }
});

export const envSchema = envSchema_;

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
    .join("\n");
  console.error(`Invalid environment configuration:\n${details}`);
  process.exit(1);
}

export const env = parsed.data;
