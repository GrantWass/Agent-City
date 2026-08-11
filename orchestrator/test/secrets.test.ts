import { describe, expect, it } from "vitest";
import { isSecretPath } from "../src/mcp.js";

describe("isSecretPath", () => {
  it("catches env files anywhere in a path", () => {
    expect(isSecretPath(".env")).toBe(true);
    expect(isSecretPath("/repo/.env")).toBe(true);
    expect(isSecretPath("/repo/.env.local")).toBe(true);
    expect(isSecretPath("/repo/.env.production")).toBe(true);
  });

  it("catches the credential shapes seen in real projects", () => {
    expect(isSecretPath("/repo/.creds.json")).toBe(true);
    expect(isSecretPath("/repo/creds.json")).toBe(true);
    expect(isSecretPath("/repo/.git-credentials")).toBe(true);
    expect(isSecretPath("/home/u/.netrc")).toBe(true);
    expect(isSecretPath("/home/u/.npmrc")).toBe(true);
    expect(isSecretPath("/keys/id_rsa")).toBe(true);
    expect(isSecretPath("/keys/id_ed25519")).toBe(true);
    expect(isSecretPath("/certs/server.pem")).toBe(true);
    expect(isSecretPath("/certs/bundle.p12")).toBe(true);
    expect(isSecretPath("/cfg/secrets.yaml")).toBe(true);
    expect(isSecretPath("/cfg/service-account-prod.json")).toBe(true);
  });

  it("handles windows-style separators", () => {
    expect(isSecretPath("C:\\\\repo\\\\.env")).toBe(true);
  });

  it("leaves ordinary source files alone", () => {
    expect(isSecretPath("/repo/src/index.ts")).toBe(false);
    expect(isSecretPath("/repo/README.md")).toBe(false);
    expect(isSecretPath("/repo/.env.example")).toBe(false);
    expect(isSecretPath("/repo/package.json")).toBe(false);
    expect(isSecretPath("/repo/environment.ts")).toBe(false);
    expect(isSecretPath("/repo/src/secrets.test.ts")).toBe(false);
    expect(isSecretPath("/repo/keychain.ts")).toBe(false);
  });

  it("ignores trailing slashes and empty input", () => {
    expect(isSecretPath("/repo/src/")).toBe(false);
    expect(isSecretPath("")).toBe(false);
  });
});
