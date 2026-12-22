/**
 * Runs several Node processes as one: their output is interleaved with each
 * line labelled by its source, and they stop together. If any of them exits,
 * the rest are stopped too, so a half-running stack never looks healthy.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

export interface Service {
  readonly name: string;
  readonly cwd: string;
  /** Arguments to Node itself: flags, then the script. */
  readonly args: readonly string[];
}

export interface SuperviseOptions {
  /** Receives one labelled line at a time, without its newline. */
  readonly write: (line: string) => void;
  /** Aborting stops every service. */
  readonly signal: AbortSignal;
  /** How long a service may take to stop before it is killed. */
  readonly stopTimeoutMs?: number;
}

export interface SuperviseResult {
  /** The service whose exit ended the run; null when the caller stopped it. */
  readonly failed: string | null;
}

function start(service: Service, label: string, write: SuperviseOptions["write"]): ChildProcess {
  const child = spawn(process.execPath, service.args, {
    cwd: service.cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => {
      write(`${label} ${line}`);
    });
  }
  return child;
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function stop(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (hasExited(child)) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const force = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  await exited;
  clearTimeout(force);
}

/** Resolves once every service has stopped. */
export async function supervise(
  services: readonly Service[],
  options: SuperviseOptions,
): Promise<SuperviseResult> {
  const width = Math.max(...services.map((service) => service.name.length));
  const running = services.map((service) => ({
    name: service.name,
    child: start(service, `${service.name.padEnd(width)} |`, options.write),
  }));

  const failed = await new Promise<string | null>((resolve) => {
    if (options.signal.aborted) resolve(null);
    options.signal.addEventListener(
      "abort",
      () => {
        resolve(null);
      },
      { once: true },
    );
    for (const { name, child } of running) {
      child.once("error", () => {
        resolve(name);
      });
      child.once("exit", () => {
        resolve(name);
      });
    }
  });

  await Promise.all(running.map(({ child }) => stop(child, options.stopTimeoutMs ?? 10_000)));
  return { failed };
}
