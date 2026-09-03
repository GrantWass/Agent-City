import { describe, expect, it } from "vitest";
import { splitTelegramMessage, telegramHtml } from "../src/telegram.js";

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

describe("markdown rendering", () => {
  it("escapes HTML outside recognized markup", () => {
    expect(telegramHtml("a < b & c")).toBe("a &lt; b &amp; c");
  });

  it("renders bold, headings, and inline code", () => {
    expect(telegramHtml("## Status\n**done**, run `npm test`"))
      .toBe("<b>Status</b>\n<b>done</b>, run <code>npm test</code>");
  });

  it("keeps fenced code verbatim, without inline formatting inside", () => {
    expect(telegramHtml("```\n**not bold** `x`\n```"))
      .toBe("<pre>**not bold** `x`</pre>");
  });

  it("renders links with escaped urls", () => {
    expect(telegramHtml("[docs](https://x.dev/a?b=1&c=2)"))
      .toBe('<a href="https://x.dev/a?b=1&amp;c=2">docs</a>');
  });

  it("leaves unmatched markers literal instead of emitting broken tags", () => {
    expect(telegramHtml("a ** b")).toBe("a ** b");
  });
});
