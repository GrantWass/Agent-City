import { db } from "./db.js";
import { env } from "./env.js";
import { submitTask } from "./jobs.js";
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

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Renders the model's markdown as Telegram HTML. Only a conservative subset is
 * translated — fenced code, inline code, bold, headings, and links — so a
 * stray character can't produce invalid markup; anything else stays literal.
 */
export function telegramHtml(text: string): string {
  let out = escapeHtml(text);
  // Code first, behind placeholders, so formatting inside code survives verbatim.
  const blocks: string[] = [];
  out = out.replace(/```[^\n]*\n?([\s\S]*?)```/g, (_m, code: string) => {
    blocks.push(`<pre>${code.trimEnd()}</pre>`);
    return `\u0000B${blocks.length - 1}\u0000`;
  });
  const spans: string[] = [];
  out = out.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    spans.push(`<code>${code}</code>`);
    return `\u0000S${spans.length - 1}\u0000`;
  });
  out = out.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  out = out.replace(/\[([^\]\n]+)\]\((https?:[^)\s"]+)\)/g, '<a href="$2">$1</a>');
  return out
    .replace(/\u0000B(\d+)\u0000/g, (_m, i: string) => blocks[Number(i)])
    .replace(/\u0000S(\d+)\u0000/g, (_m, i: string) => spans[Number(i)]);
}

async function sendMessage(token: string, chatId: number, text: string) {
  for (const chunk of splitTelegramMessage(text)) {
    try {
      await telegramCall(token, "sendMessage", {
        chat_id: chatId,
        text: telegramHtml(chunk),
        parse_mode: "HTML",
      });
    } catch (error) {
      // Bad markup must not lose the reply: resend that chunk unparsed.
      if (!/parse|entities/i.test((error as Error).message)) throw error;
      await telegramCall(token, "sendMessage", { chat_id: chatId, text: chunk });
    }
  }
}

export async function sendTelegramToOwner(text: string): Promise<boolean> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const allowedUserId = env.TELEGRAM_ALLOWED_USER_ID;
  if (!token || !allowedUserId || allowedUserId <= 0) return false;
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
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const allowedUserId = env.TELEGRAM_ALLOWED_USER_ID;
  if (!token) return;
  if (!allowedUserId || allowedUserId <= 0) {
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
