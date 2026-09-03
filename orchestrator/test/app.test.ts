import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

const app = await createApp(false);
beforeAll(() => app.ready());
afterAll(() => app.close());

describe("HTTP errors", () => {
  it("maps missing resources and invalid input consistently", async () => {
    expect((await app.inject({ method: "GET", url: "/agents/missing" })).statusCode).toBe(404);
    const invalid = await app.inject({ method: "POST", url: "/todos", payload: { text: "" } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ error: "Todo text is required" });
  });
});
