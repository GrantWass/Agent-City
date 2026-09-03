import { env } from "./env.js";

// Phone push via ntfy.sh: publish to a topic; the ntfy app subscribed to that
// topic receives it. No account needed — the topic string is the only secret.
const NTFY_SERVER = env.NTFY_SERVER;
const NTFY_TOPIC = env.NTFY_TOPIC ?? "";

export async function notify(
  title: string,
  message: string,
  opts: { priority?: "high" | "default"; tags?: string; click?: string; strict?: boolean } = {}
): Promise<void> {
  if (!NTFY_TOPIC) return;
  try {
    const response = await fetch(`${NTFY_SERVER}/${NTFY_TOPIC}`, {
      method: "POST",
      headers: {
        Title: title,
        Priority: opts.priority ?? "default",
        Tags: opts.tags ?? "",
        // Tapping the notification opens the PR instead of just the app.
        ...(opts.click ? { Click: opts.click } : {}),
      },
      body: message.slice(0, 2000),
    });
    if (!response.ok) throw new Error(`ntfy returned HTTP ${response.status}`);
  } catch (err) {
    if (opts.strict) throw err;
    console.error("ntfy publish failed:", (err as Error).message);
  }
}

export function notificationsConfigured(): boolean {
  return NTFY_TOPIC.length > 0;
}
