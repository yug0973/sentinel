import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fillSecrets } from "../src/env-file.ts";
import { ROOT } from "../src/services.ts";

const EXAMPLE = readFileSync(join(ROOT, ".env.example"), "utf8");

function valueOf(contents: string, name: string): string {
  return new RegExp(`^${name}=(.*)$`, "m").exec(contents)?.[1] ?? "";
}

describe("fillSecrets", () => {
  it("fills the real .env.example with secrets in the formats config accepts", () => {
    const filled = fillSecrets(EXAMPLE);
    expect(valueOf(filled, "SESSION_SECRET").length).toBeGreaterThanOrEqual(32);
    expect(Buffer.from(valueOf(filled, "ENCRYPTION_KEY"), "base64")).toHaveLength(32);
  });

  it("generates different secrets every time", () => {
    expect(valueOf(fillSecrets(EXAMPLE), "ENCRYPTION_KEY")).not.toBe(
      valueOf(fillSecrets(EXAMPLE), "ENCRYPTION_KEY"),
    );
  });

  it("leaves every other line as it was", () => {
    const others = (contents: string) =>
      contents.split("\n").filter((line) => !/^(SESSION_SECRET|ENCRYPTION_KEY)=/.test(line));
    expect(others(fillSecrets(EXAMPLE))).toEqual(others(EXAMPLE));
  });

  it("refuses a template without a blank line for a secret", () => {
    expect(() => fillSecrets("SESSION_SECRET=\n")).toThrow("no blank ENCRYPTION_KEY= line");
    expect(() => fillSecrets("SESSION_SECRET=set\nENCRYPTION_KEY=\n")).toThrow("SESSION_SECRET");
  });
});
