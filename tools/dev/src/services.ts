/**
 * How each part of the stack is run from source. Every command starts Node
 * directly, with no shell or package-manager wrapper in between, so stopping
 * the child stops the real process on every platform.
 */
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { Service } from "./supervisor.ts";

export const ROOT = resolve(import.meta.dirname, "../../..");
export const ENV_FILE = join(ROOT, ".env");
const PORTS_DIR = join(ROOT, "tools/dev/ports");

/** Node flags that run a workspace's TypeScript source, as its `dev` script does. */
const FROM_SOURCE = ["--conditions=@sentinel/source", "--import", "tsx"];

export type ProcessName = "api" | "dispatcher" | "worker" | "notifier";

/** One of Sentinel's processes. Its port file comes last, so it wins over .env. */
export function sentinelProcess(name: ProcessName): Service {
  return {
    name,
    cwd: join(ROOT, "apps", name),
    args: [
      `--env-file=${ENV_FILE}`,
      `--env-file=${join(PORTS_DIR, `${name}.env`)}`,
      ...FROM_SOURCE,
      "src/main.ts",
    ],
  };
}

/** The dashboard's dev server. Vite is resolved, not assumed: package managers place it differently. */
export function dashboard(): Service {
  const cwd = join(ROOT, "apps/web");
  const vite = createRequire(join(cwd, "package.json")).resolve("vite/package.json");
  return { name: "web", cwd, args: [join(dirname(vite), "bin/vite.js")] };
}

/** One of the database command-line tools: `migrate` or `seed`. */
export function databaseTool(name: "migrate" | "seed"): Service {
  return {
    name,
    cwd: join(ROOT, "packages/db"),
    args: [`--env-file=${ENV_FILE}`, ...FROM_SOURCE, `src/cli/${name}.ts`],
  };
}
