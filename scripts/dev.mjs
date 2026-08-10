#!/usr/bin/env node
/**
 * Runs the orchestrator and the frontend together, so `npm run dev` is one
 * command. Output is prefixed per process, and Ctrl-C stops both.
 *
 * Each child is spawned in its own process group: npm spawns tsx/vite as
 * grandchildren, and killing only the npm wrapper would leave them holding
 * ports 3001 and 5173.
 */
import { spawn } from "node:child_process";
import process from "node:process";

const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, s) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);

const SERVICES = [
  { name: "api", workspace: "orchestrator", color: 36, url: "http://localhost:3001" },
  { name: "ui", workspace: "frontend", color: 35, url: "http://localhost:5173" },
];

const width = Math.max(...SERVICES.map((s) => s.name.length));
const children = [];
let shuttingDown = false;

function prefixed(service, chunk) {
  const tag = paint(service.color, `[${service.name.padEnd(width)}]`);
  for (const line of chunk.toString().split("\n")) {
    // Vite and Fastify both emit blank padding lines; drop them so the
    // interleaved output stays readable. On Ctrl-C npm also reports its child
    // being killed as an error, which is just noise during a clean shutdown.
    if (!line.trim()) continue;
    if (shuttingDown && line.startsWith("npm error")) continue;
    process.stdout.write(`${tag} ${line}\n`);
  }
}

function stopAll(signal = "SIGTERM") {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const { child } of children) {
    // Negative pid targets the whole group; the child may already be gone.
    try {
      process.kill(-child.pid, signal);
    } catch {
      /* already exited */
    }
  }
}

for (const service of SERVICES) {
  const child = spawn("npm", ["run", "dev", "--workspace", service.workspace], {
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
    detached: true,
  });

  child.stdout.on("data", (c) => prefixed(service, c));
  child.stderr.on("data", (c) => prefixed(service, c));

  child.on("exit", (code, signal) => {
    if (shuttingDown) return;
    const how = signal ? `signal ${signal}` : `code ${code}`;
    process.stdout.write(paint(31, `\n[${service.name}] exited (${how}) — stopping the other.\n`));
    stopAll();
    process.exitCode = code ?? 1;
  });

  children.push({ service, child });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    process.stdout.write("\nStopping…\n");
    stopAll();
  });
}

process.stdout.write(
  SERVICES.map((s) => `${paint(s.color, `[${s.name.padEnd(width)}]`)} ${s.url}`).join("\n") +
    "\n\n"
);
