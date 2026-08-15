import { describe, expect, it } from "vitest";
import { splitTelegramMessage } from "../src/telegram.js";

describe("Telegram transport", () => {
  it("keeps ordinary replies in one message", () => {
    expect(splitTelegramMessage("hello")).toEqual(["hello"]);
  });

  it("splits long replies without losing content", () => {
    const input = `${"a".repeat(2500)}\n${"b".repeat(2500)}`;
    const chunks = splitTelegramMessage(input);
    expect(chunks.every((chunk) => chunk.length <= 4000)).toBe(true);
    expect(chunks.join("\n")).toBe(input);
  });
});
