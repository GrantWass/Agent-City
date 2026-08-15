import { db } from "./db.js";
import { submitTask } from "./agents.js";
import { getActiveConversationId } from "./conversations.js";

const BOT_KEY = "orchestrator";
const MAX_MESSAGE = 4000;

interface TelegramUser { id: number }
interface TelegramMessage {
  chat: { id: number; type: string };
  from?: TelegramUser;
  text?: string;
}
interface TelegramUpdate { update_id: number; message?: TelegramMessage }
interface TelegramResponse<T> { ok: boolean; result: T; description?: string }

export function splitTelegramMessage(text: string, limit = MAX_MESSAGE): string[] {
  const value = text.trim() || "Done.";
  const chunks: string[] = [];
  let rest = value;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < Math.floor(limit * 0.5)) cut = rest.lastIndexOf(" ", limit);
    if (cut < Math.floor(limit * 0.5)) cut = limit;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function telegramPrompt(text: string): string {
  return `[Telegram message from the user]\n${text}`;
}

async function telegramCall<T>(token: string, method: string, body?: Record<string, unknown>): Promise<T> {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json() as TelegramResponse<T>;
  if (!response.ok || !payload.ok) throw new Error(payload.description ?? `Telegram ${method} failed`);
  return payload.result;
}

async function sendMessage(token: string, chatId: number, text: string) {
  for (const chunk of splitTelegramMessage(text)) {
    await telegramCall(token, "sendMessage", { chat_id: chatId, text: chunk });
  }
}

export async function sendTelegramToOwner(text: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const allowedUserId = Number(process.env.TELEGRAM_ALLOWED_USER_ID);
  if (!token || !Number.isSafeInteger(allowedUserId) || allowedUserId <= 0) return false;
  await sendMessage(token, allowedUserId, text);
  return true;
}

function storedOffset(): number {
  return (db.prepare(`SELECT update_offset FROM telegram_state WHERE bot_key=?`).get(BOT_KEY) as
    { update_offset: number } | undefined)?.update_offset ?? 0;
}

function saveOffset(offset: number) {
  db.prepare(
    `INSERT INTO telegram_state (bot_key,update_offset) VALUES (?,?)
     ON CONFLICT(bot_key) DO UPDATE SET update_offset=excluded.update_offset,updated_at=datetime('now')`
  ).run(BOT_KEY, offset);
}

async function handleMessage(token: string, allowedUserId: number, message: TelegramMessage) {
  if (message.chat.type !== "private" || message.from?.id !== allowedUserId || !message.text?.trim()) return;
  await telegramCall(token, "sendChatAction", { chat_id: message.chat.id, action: "typing" });
  const conversationId = getActiveConversationId("orchestrator");
  await new Promise<void>((resolve) => {
    submitTask("orchestrator", telegramPrompt(message.text!), {
      conversationId,
      onDone: (result) => { void sendMessage(token, message.chat.id, result).then(resolve, resolve); },
      onError: (error) => { void sendMessage(token, message.chat.id, `Task failed: ${error.message}`).then(resolve, resolve); },
    });
  });
}

export function startTelegram(log: (message: string) => void = console.log) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const allowedUserId = Number(process.env.TELEGRAM_ALLOWED_USER_ID);
  if (!token) return;
  if (!Number.isSafeInteger(allowedUserId) || allowedUserId <= 0) {
    log("Telegram is configured but disabled until TELEGRAM_ALLOWED_USER_ID is set");
    return;
  }
  let stopped = false;
  let delay = 1_000;
  const poll = async () => {
    while (!stopped) {
      try {
        const updates = await telegramCall<TelegramUpdate[]>(token, "getUpdates", {
          offset: storedOffset(), timeout: 25, allowed_updates: ["message"],
        });
        for (const update of updates) {
          // Persist before processing: at-most-once delivery is safer than executing a command twice.
          saveOffset(update.update_id + 1);
          if (update.message) await handleMessage(token, allowedUserId, update.message);
        }
        delay = 1_000;
      } catch (error) {
        log(`Telegram polling error: ${(error as Error).message}`);
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 60_000);
      }
    }
  };
  void telegramCall(token, "deleteWebhook", { drop_pending_updates: false })
    .then(() => { log("Telegram concierge started"); return poll(); })
    .catch((error) => log(`Telegram startup failed: ${(error as Error).message}`));
  return () => { stopped = true; };
}
