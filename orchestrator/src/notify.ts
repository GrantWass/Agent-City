// Phone push via ntfy.sh: publish to a topic; the ntfy app subscribed to that
// topic receives it. No account needed — the topic string is the only secret.
const NTFY_SERVER = process.env.NTFY_SERVER ?? "https://ntfy.sh";
const NTFY_TOPIC = process.env.NTFY_TOPIC ?? "";

export async function notify(
  title: string,
  message: string,
  opts: { priority?: "high" | "default"; tags?: string; click?: string } = {}
): Promise<void> {
  if (!NTFY_TOPIC) return;
  try {
    await fetch(`${NTFY_SERVER}/${NTFY_TOPIC}`, {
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
  } catch (err) {
    // Notifications are best-effort; never fail a task over one.
    console.error("ntfy publish failed:", (err as Error).message);
  }
}

export function notificationsConfigured(): boolean {
  return NTFY_TOPIC.length > 0;
}
