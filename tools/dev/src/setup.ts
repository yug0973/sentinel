/**
 * `pnpm dev:setup`: everything between a fresh clone and `pnpm dev`.
 *
 *   1. write .env with fresh secrets, unless there is one
 *   2. start Postgres, Redis and the probe target in Docker
 *   3. apply migrations
 *   4. seed a demo account, whose password is printed once
 *
 * Every step is safe to repeat.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fillSecrets } from "./env-file.ts";
import { databaseTool, ENV_FILE, ROOT } from "./services.ts";

function say(message: string): void {
  process.stdout.write(`\n> ${message}\n`);
}

function run(command: string, args: readonly string[], cwd: string, hint: string): void {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`${hint}${result.error === undefined ? "" : ` (${result.error.message})`}`);
  }
}

function setup(): void {
  if (existsSync(ENV_FILE)) {
    say("Keeping your existing .env");
  } else {
    writeFileSync(ENV_FILE, fillSecrets(readFileSync(join(ROOT, ".env.example"), "utf8")), {
      mode: 0o600,
    });
    say("Wrote .env with new secrets");
  }

  say("Starting Postgres, Redis and the probe target");
  run(
    "docker",
    ["compose", "up", "-d", "--wait"],
    ROOT,
    "Docker could not start the services. Is Docker running, and are ports 5432, 6379 and 8080 free? .env can change them.",
  );

  for (const [tool, message] of [
    ["migrate", "Applying migrations"],
    ["seed", "Creating the demo account"],
  ] as const) {
    say(message);
    const { args, cwd } = databaseTool(tool);
    run(process.execPath, args, cwd, `${message} failed; the error is above.`);
  }

  say("Ready. Start Sentinel with: pnpm dev");
}

try {
  setup();
} catch (error) {
  process.stderr.write(`\n${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
