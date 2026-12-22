/**
 * `pnpm dev`: runs the whole stack from source until Ctrl+C.
 *
 *   dashboard  http://localhost:5173   (Vite, reloads on change)
 *   api        http://localhost:3000
 *   dispatcher, worker, notifier on 3001-3003, for /ready and /metrics
 *
 * Restart it after changing anything outside apps/web.
 */
import { existsSync } from "node:fs";
import { dashboard, ENV_FILE, sentinelProcess } from "./services.ts";
import { supervise } from "./supervisor.ts";

function write(line: string): void {
  process.stdout.write(`${line}\n`);
}

if (existsSync(ENV_FILE)) {
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      controller.abort();
    });
  }

  write("Starting Sentinel. The dashboard will be at http://localhost:5173 (Ctrl+C stops it).");
  const { failed } = await supervise(
    [
      sentinelProcess("api"),
      sentinelProcess("dispatcher"),
      sentinelProcess("worker"),
      sentinelProcess("notifier"),
      dashboard(),
    ],
    { write, signal: controller.signal },
  );
  if (failed !== null) {
    process.stderr.write(`\n${failed} stopped, so everything was stopped. Its error is above.\n`);
    process.exitCode = 1;
  }
} else {
  process.stderr.write("There is no .env yet. Run this first: pnpm dev:setup\n");
  process.exitCode = 1;
}
