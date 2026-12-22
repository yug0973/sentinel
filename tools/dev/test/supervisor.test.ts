import { describe, expect, it } from "vitest";
import { supervise, type Service } from "../src/supervisor.ts";

const script = (name: string, code: string): Service => ({
  name,
  cwd: import.meta.dirname,
  args: ["-e", code],
});
const FOREVER = "console.log(process.pid); setInterval(() => {}, 1000)";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("supervise", () => {
  it("labels each line with its service, names aligned", async () => {
    const lines: string[] = [];
    await supervise([script("api", "console.log('one\\ntwo')"), script("worker", FOREVER)], {
      write: (line) => lines.push(line),
      signal: new AbortController().signal,
    });
    expect(lines).toContain("api    | one");
    expect(lines).toContain("api    | two");
  });

  it("stops the others when one exits, and names it", async () => {
    let pid = 0;
    const controller = new AbortController();
    const result = await supervise(
      [
        script("steady", FOREVER),
        script("broken", "setTimeout(() => { console.error('boom'); process.exit(3) }, 1000)"),
      ],
      {
        write: (line) => {
          const match = /^steady \| (\d+)$/.exec(line);
          if (match !== null) pid = Number(match[1]);
        },
        signal: controller.signal,
      },
    );
    expect(result.failed).toBe("broken");
    expect(pid).toBeGreaterThan(0);
    expect(isAlive(pid)).toBe(false);
  });

  it("stops everything when the caller asks, without blaming a service", async () => {
    const pids: number[] = [];
    const controller = new AbortController();
    const result = await supervise([script("a", FOREVER), script("b", FOREVER)], {
      write: (line) => {
        pids.push(Number(line.split("| ")[1]));
        if (pids.length === 2) controller.abort();
      },
      signal: controller.signal,
    });
    expect(result.failed).toBeNull();
    expect(pids.map(isAlive)).toEqual([false, false]);
  });
});
