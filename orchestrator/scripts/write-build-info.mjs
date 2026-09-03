// Records what the dist was built from. /health reads this instead of asking
// git at runtime: the checkout moves on without a rebuild, and a sha read from
// the working tree makes a stale process look current — which is exactly how a
// build days out of date went unnoticed.
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const sha = (() => {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
})();

writeFileSync(
  new URL("../dist/build-info.json", import.meta.url),
  JSON.stringify({ sha, builtAt: new Date().toISOString() }, null, 2)
);
