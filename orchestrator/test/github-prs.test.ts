import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { buildDigest } from "../src/digest.js";
import {
  openPrSummary,
  queryOpenPrs,
  renderOpenPrs,
  replaceRepoPullRequests,
  type OpenPrRow,
} from "../src/github.js";

beforeEach(() => {
  db.prepare(`DELETE FROM discovered_prs`).run();
});

interface PrInput {
  number: number;
  title: string;
  headRefName: string;
  baseRefName: string;
  isDraft?: boolean;
  reviewDecision?: string | null;
  url: string;
  updatedAt: string;
}

function pr(overrides: Partial<PrInput> = {}): PrInput {
  return {
    number: 1,
    title: "Fix the thing",
    headRefName: "fix-thing",
    baseRefName: "main",
    isDraft: false,
    reviewDecision: null,
    url: "https://github.com/o/r/pull/1",
    updatedAt: "2026-08-20T10:00:00Z",
    ...overrides,
  };
}

describe("discovered pull requests", () => {
  it("upserts and prunes per repo, so closed PRs drop out", () => {
    replaceRepoPullRequests("o/r", [pr(), pr({ number: 2 })]);
    replaceRepoPullRequests("o/r", [pr({ number: 2, title: "Edited title" })]);

    const rows = queryOpenPrs();
    expect(rows.map((r) => r.number)).toEqual([2]);
    expect(rows[0]).toMatchObject({ repo: "o/r", title: "Edited title" });
  });

  it("keeps repos separate", () => {
    replaceRepoPullRequests("o/one", [pr()]);
    replaceRepoPullRequests("o/two", [pr({ number: 7 })]);

    expect(queryOpenPrs().map((r) => `${r.repo}#${r.number}`)).toEqual(["o/one#1", "o/two#7"]);
    expect(queryOpenPrs({ repo: "o/two" }).map((r) => r.number)).toEqual([7]);
  });

  it("respects the limit", () => {
    replaceRepoPullRequests(
      "o/r",
      [1, 2, 3].map((n) => pr({ number: n }))
    );
    expect(queryOpenPrs({ limit: 2 })).toHaveLength(2);
  });

  it("renders draft and review flags, plain otherwise", () => {
    const rows = [
      pr(),
      pr({ number: 2, isDraft: true }),
      pr({ number: 3, reviewDecision: "APPROVED" }),
    ].map((p) => ({
      repo: "o/r",
      number: p.number,
      title: p.title,
      head_branch: p.headRefName,
      base_branch: p.baseRefName,
      is_draft: p.isDraft ? 1 : 0,
      review_decision: p.reviewDecision ?? "",
      url: p.url,
      updated_at: p.updatedAt,
    })) as OpenPrRow[];

    const text = renderOpenPrs(rows);
    expect(text).toContain("o/r#1 Fix the thing");
    expect(text).toContain("#2 [draft]");
    expect(text).toContain("#3 [review approved]");
    // REVIEW_REQUIRED is the default state, not news.
    expect(text).not.toContain("review required");
  });

  it("points at the sync when the cache is empty", () => {
    expect(openPrSummary()).toContain("refresh");
  });

  it("shows waiting PRs in the digest without making a quiet window loud", () => {
    replaceRepoPullRequests("o/r", [pr()]);
    const digest = buildDigest(24);
    expect(digest.prs).toHaveLength(1);
    expect(digest.prs[0]).toMatchObject({ repo: "o/r", number: 1 });
    // Standing state, not an overnight event.
    expect(digest.quiet).toBe(true);
  });
});
