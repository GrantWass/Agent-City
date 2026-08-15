/**
 * A minimal 5-field cron matcher (minute hour day-of-month month day-of-week).
 *
 * Only what a scheduler needs: "does this instant match?" and "when was the last
 * matching instant?". The second question is what makes runs survive downtime —
 * if the orchestrator was asleep at 08:00, it still sees that 08:00 has passed
 * and that the routine hasn't run since.
 */

export interface CronFields {
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
  /** Restricted day fields combine with OR, per standard cron. */
  domRestricted: boolean;
  dowRestricted: boolean;
}

const RANGES: Record<string, [number, number]> = {
  minute: [0, 59],
  hour: [0, 23],
  dayOfMonth: [1, 31],
  month: [1, 12],
  dayOfWeek: [0, 6],
};

const NAMES: Record<string, Record<string, number>> = {
  month: {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
    jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
  },
  dayOfWeek: { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 },
};

function parseField(raw: string, field: keyof typeof RANGES): Set<number> {
  const [min, max] = RANGES[field];
  const values = new Set<number>();

  for (const part of raw.split(",")) {
    const chunk = part.trim().toLowerCase();
    if (!chunk) throw new Error(`Empty value in ${field} field`);

    const [spec, stepRaw] = chunk.split("/");
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) {
      throw new Error(`Invalid step '${stepRaw}' in ${field} field`);
    }

    let lo: number;
    let hi: number;
    if (spec === "*") {
      lo = min;
      hi = max;
    } else if (spec.includes("-")) {
      const [a, b] = spec.split("-");
      lo = toNumber(a, field);
      hi = toNumber(b, field);
    } else {
      lo = toNumber(spec, field);
      // A bare value with a step means "from here to the end" (e.g. 5/10).
      hi = stepRaw === undefined ? lo : max;
    }

    if (lo > hi) throw new Error(`Range start after end in ${field} field: '${spec}'`);
    if (lo < min || hi > max) {
      throw new Error(`Value out of range (${min}-${max}) in ${field} field: '${spec}'`);
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }

  return values;
}

function toNumber(token: string, field: string): number {
  const named = NAMES[field]?.[token];
  if (named !== undefined) return named;
  const n = Number(token);
  if (!Number.isInteger(n)) throw new Error(`Invalid value '${token}' in ${field} field`);
  // Cron accepts 7 as Sunday alongside 0.
  if (field === "dayOfWeek" && n === 7) return 0;
  return n;
}

const ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

export function parseCron(expression: string): CronFields {
  const normalized = ALIASES[expression.trim().toLowerCase()] ?? expression;
  const parts = normalized.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Cron expression needs 5 fields (got ${parts.length}): '${expression}'`);
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
  return {
    minute: parseField(minute, "minute"),
    hour: parseField(hour, "hour"),
    dayOfMonth: parseField(dayOfMonth, "dayOfMonth"),
    month: parseField(month, "month"),
    dayOfWeek: parseField(dayOfWeek, "dayOfWeek"),
    domRestricted: dayOfMonth.trim() !== "*",
    dowRestricted: dayOfWeek.trim() !== "*",
  };
}

export function isValidCron(expression: string): boolean {
  try {
    parseCron(expression);
    return true;
  } catch {
    return false;
  }
}

/** Matches against local time, which is what a user setting "8am" means. */
export function matches(fields: CronFields, date: Date): boolean {
  if (!fields.minute.has(date.getMinutes())) return false;
  if (!fields.hour.has(date.getHours())) return false;
  if (!fields.month.has(date.getMonth() + 1)) return false;

  const domHit = fields.dayOfMonth.has(date.getDate());
  const dowHit = fields.dayOfWeek.has(date.getDay());

  // Standard cron: when both day fields are restricted they OR together;
  // when only one is, it alone decides.
  if (fields.domRestricted && fields.dowRestricted) return domHit || dowHit;
  if (fields.domRestricted) return domHit;
  if (fields.dowRestricted) return dowHit;
  return true;
}

const MINUTE_MS = 60_000;

/**
 * The most recent instant at or before `from` that matches, or null if there is
 * none within `lookbackDays`. Walking minute-by-minute is fine at this scale and
 * avoids the calendar edge cases a closed-form solver has to get right.
 */
export function previousMatch(
  fields: CronFields,
  from: Date = new Date(),
  lookbackDays = 7
): Date | null {
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);

  for (let i = 0; i <= lookbackDays * 24 * 60; i++) {
    if (matches(fields, cursor)) return new Date(cursor.getTime());
    cursor.setTime(cursor.getTime() - MINUTE_MS);
  }
  return null;
}

/** The next matching local-time slot strictly after `from`. */
export function nextMatch(fields: CronFields, from: Date = new Date(), lookaheadDays = 370): Date | null {
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setTime(cursor.getTime() + MINUTE_MS);
  for (let i = 0; i <= lookaheadDays * 24 * 60; i++) {
    if (matches(fields, cursor)) return new Date(cursor.getTime());
    cursor.setTime(cursor.getTime() + MINUTE_MS);
  }
  return null;
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Plain-language summary for the UI, so a cron string isn't the only affordance. */
export function describeCron(expression: string): string {
  let fields: CronFields;
  try {
    fields = parseCron(expression);
  } catch (err) {
    return `Invalid: ${(err as Error).message}`;
  }

  const parts = (ALIASES[expression.trim().toLowerCase()] ?? expression).trim().split(/\s+/);
  const [minuteRaw, hourRaw, domRaw, , dowRaw] = parts;

  const everyMinute = minuteRaw === "*";
  const everyHour = hourRaw === "*";

  let when: string;
  if (everyMinute && everyHour) {
    when = "every minute";
  } else if (everyHour && fields.minute.size === 1) {
    when = `hourly at :${String([...fields.minute][0]).padStart(2, "0")}`;
  } else if (everyMinute) {
    when = `every minute during ${listHours(fields.hour)}`;
  } else if (fields.hour.size * fields.minute.size <= 6) {
    const times = [...fields.hour]
      .flatMap((h) => [...fields.minute].map((m) => `${pad(h)}:${pad(m)}`))
      .sort();
    when = `at ${times.join(", ")}`;
  } else {
    when = `${fields.minute.size * fields.hour.size} times a day`;
  }

  const days: string[] = [];
  if (fields.dowRestricted) {
    days.push(
      fields.dayOfWeek.size === 7
        ? "every day"
        : `on ${[...fields.dayOfWeek].sort().map((d) => DAY_NAMES[d]).join(", ")}`
    );
  }
  if (fields.domRestricted) days.push(`on day ${domRaw} of the month`);

  return days.length ? `${when}, ${days.join(" or ")}` : `${when}, every day`;
}

const pad = (n: number) => String(n).padStart(2, "0");

function listHours(hours: Set<number>): string {
  const list = [...hours].sort((a, b) => a - b);
  if (list.length > 4) return `${list.length} hours`;
  return list.map((h) => `${pad(h)}:00`).join(", ");
}

/** Presets offered in the UI; free-text cron is still accepted. */
export const CRON_PRESETS = [
  { label: "Every hour", value: "0 * * * *" },
  { label: "Every 30 minutes", value: "*/30 * * * *" },
  { label: "Daily at 7am", value: "0 7 * * *" },
  { label: "Daily at 8am", value: "0 8 * * *" },
  { label: "Weekdays at 9am", value: "0 9 * * 1-5" },
  { label: "Weekly (Monday 9am)", value: "0 9 * * 1" },
  { label: "Monthly (1st, 9am)", value: "0 9 1 * *" },
];
