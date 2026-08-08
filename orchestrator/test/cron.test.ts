import { describe, expect, it } from "vitest";
import { describeCron, isValidCron, matches, parseCron, previousMatch } from "../src/cron.js";

/** Local-time construction, since cron is evaluated in local time. */
const at = (y: number, mo: number, d: number, h: number, mi: number) =>
  new Date(y, mo - 1, d, h, mi, 0, 0);

describe("parseCron", () => {
  it("accepts the standard field forms", () => {
    expect(isValidCron("0 8 * * *")).toBe(true);
    expect(isValidCron("*/15 * * * *")).toBe(true);
    expect(isValidCron("0 9 * * 1-5")).toBe(true);
    expect(isValidCron("0 0,12 1 */2 *")).toBe(true);
    expect(isValidCron("30 9 * jan mon")).toBe(true);
  });

  it("accepts shorthand aliases", () => {
    expect(isValidCron("@daily")).toBe(true);
    expect(isValidCron("@hourly")).toBe(true);
  });

  it("rejects malformed expressions", () => {
    expect(isValidCron("0 8 * *")).toBe(false); // too few fields
    expect(isValidCron("0 8 * * * *")).toBe(false); // too many
    expect(isValidCron("60 * * * *")).toBe(false); // minute out of range
    expect(isValidCron("* 24 * * *")).toBe(false); // hour out of range
    expect(isValidCron("* * * * 9")).toBe(false); // weekday out of range
    expect(isValidCron("*/0 * * * *")).toBe(false); // zero step
    expect(isValidCron("10-5 * * * *")).toBe(false); // inverted range
    expect(isValidCron("abc * * * *")).toBe(false);
    expect(isValidCron("")).toBe(false);
  });

  it("expands steps, ranges and lists", () => {
    expect([...parseCron("*/20 * * * *").minute]).toEqual([0, 20, 40]);
    expect([...parseCron("0 9-11 * * *").hour]).toEqual([9, 10, 11]);
    expect([...parseCron("0 0 * * 1,3,5").dayOfWeek]).toEqual([1, 3, 5]);
    // A bare value with a step runs from that value to the end of the range.
    expect([...parseCron("5/15 * * * *").minute]).toEqual([5, 20, 35, 50]);
  });

  it("treats weekday 7 as Sunday", () => {
    expect(parseCron("0 0 * * 7").dayOfWeek.has(0)).toBe(true);
  });
});

describe("matches", () => {
  it("matches a daily time and nothing else", () => {
    const fields = parseCron("30 8 * * *");
    expect(matches(fields, at(2026, 3, 10, 8, 30))).toBe(true);
    expect(matches(fields, at(2026, 3, 10, 8, 31))).toBe(false);
    expect(matches(fields, at(2026, 3, 10, 9, 30))).toBe(false);
  });

  it("restricts to weekdays", () => {
    const fields = parseCron("0 9 * * 1-5");
    // 2026-03-09 is a Monday, 2026-03-14 a Saturday.
    expect(matches(fields, at(2026, 3, 9, 9, 0))).toBe(true);
    expect(matches(fields, at(2026, 3, 14, 9, 0))).toBe(false);
  });

  it("ORs day-of-month with day-of-week when both are restricted", () => {
    // Standard cron: the 1st OR any Monday.
    const fields = parseCron("0 0 1 * 1");
    expect(matches(fields, at(2026, 4, 1, 0, 0))).toBe(true); // 1st (a Wednesday)
    expect(matches(fields, at(2026, 4, 6, 0, 0))).toBe(true); // a Monday
    expect(matches(fields, at(2026, 4, 7, 0, 0))).toBe(false); // neither
  });

  it("uses day-of-month alone when day-of-week is unrestricted", () => {
    const fields = parseCron("0 0 15 * *");
    expect(matches(fields, at(2026, 4, 15, 0, 0))).toBe(true);
    expect(matches(fields, at(2026, 4, 16, 0, 0))).toBe(false);
  });
});

describe("previousMatch", () => {
  it("returns the current instant when it matches", () => {
    const fields = parseCron("0 8 * * *");
    const now = at(2026, 3, 10, 8, 0);
    expect(previousMatch(fields, now)?.getTime()).toBe(now.getTime());
  });

  it("finds the most recent slot earlier the same day", () => {
    const fields = parseCron("0 8 * * *");
    // At 09:30 the last 08:00 slot was 90 minutes ago -- this is what lets a
    // routine catch up after the machine was asleep.
    expect(previousMatch(fields, at(2026, 3, 10, 9, 30))?.getTime()).toBe(
      at(2026, 3, 10, 8, 0).getTime()
    );
  });

  it("crosses midnight to the previous day", () => {
    const fields = parseCron("0 8 * * *");
    expect(previousMatch(fields, at(2026, 3, 10, 7, 0))?.getTime()).toBe(
      at(2026, 3, 9, 8, 0).getTime()
    );
  });

  it("ignores seconds when deciding the slot", () => {
    const fields = parseCron("0 8 * * *");
    const withSeconds = new Date(2026, 2, 10, 8, 0, 45);
    expect(previousMatch(fields, withSeconds)?.getTime()).toBe(at(2026, 3, 10, 8, 0).getTime());
  });

  it("returns null when nothing matches inside the lookback", () => {
    // Feb 30th never occurs.
    expect(previousMatch(parseCron("0 0 30 2 *"), at(2026, 3, 10, 12, 0), 7)).toBeNull();
  });

  it("finds a weekly slot within the default lookback", () => {
    const fields = parseCron("0 9 * * 1"); // Mondays at 09:00
    const friday = at(2026, 3, 13, 12, 0);
    expect(previousMatch(fields, friday)?.getTime()).toBe(at(2026, 3, 9, 9, 0).getTime());
  });
});

describe("describeCron", () => {
  it("summarizes common schedules in plain language", () => {
    expect(describeCron("0 8 * * *")).toBe("at 08:00, every day");
    expect(describeCron("0 * * * *")).toBe("hourly at :00, every day");
    expect(describeCron("* * * * *")).toBe("every minute, every day");
    expect(describeCron("0 9 * * 1-5")).toContain("Monday");
    expect(describeCron("0 9 1 * *")).toContain("day 1 of the month");
  });

  it("reports invalid expressions instead of throwing", () => {
    expect(describeCron("nonsense")).toMatch(/^Invalid:/);
  });
});
