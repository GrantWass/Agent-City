/**
 * Shared low-level helpers. Each eliminates a duplicated pattern across modules.
 */

/** Convert a Date to a SQLite-friendly UTC timestamp 'YYYY-MM-DD HH:MM:SS'. */
export function toSqliteStamp(date: Date): string {
  return date.toISOString().replace("T", " ").slice(0, 19);
}

/** Safely extract a message from any caught value. Null-safe. */
export function extractError(error: unknown): string {
  if (error == null) return "Unknown error";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message ?? String(error);
  return String(error);
}

/** Parse a JSON column from SQLite with a fallback on parse failure or null. */
export function parseJsonColumn<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class HttpError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

export function badRequest<T>(fn: () => T): T {
  try { return fn(); }
  catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, extractError(error));
  }
}

export function required<T>(value: T | null | undefined, message: string): T {
  if (value == null || value === false) throw new HttpError(404, message);
  return value as T;
}
