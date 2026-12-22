/**
 * Lighthouse's accessibility category must score 100 on every screen (Phase 7).
 * Lighthouse drives the same browser over the DevTools protocol; a persistent
 * profile lets it share the signed-in session, and storage is left alone so
 * the session survives each audit.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import lighthouse from "lighthouse";

const DEBUGGING_PORT = 9333;

const SCREENS = [
  ["sign in", "/login"],
  ["overview", "/"],
  ["new monitor", "/monitors/new"],
  ["incidents", "/incidents"],
  ["channels", "/channels"],
  ["status pages", "/status-pages"],
  ["settings", "/settings"],
] as const;

test("Lighthouse accessibility scores 100 on every screen", async ({ playwright }, testInfo) => {
  const baseURL = testInfo.project.use.baseURL;
  if (baseURL === undefined) throw new Error("playwright.config.ts sets use.baseURL");
  const channel = testInfo.project.use.channel;
  // A short path: Chrome refuses profiles under Windows' long test-output paths.
  const profile = mkdtempSync(join(tmpdir(), "sentinel-lh-"));
  const context = await playwright.chromium.launchPersistentContext(profile, {
    ...(channel === undefined ? {} : { channel }),
    args: [`--remote-debugging-port=${String(DEBUGGING_PORT)}`],
    baseURL,
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const run = randomBytes(4).toString("hex");
    await page.goto("/register");
    await page.getByLabel("Email").fill(`e2e-lighthouse-${run}@example.test`);
    await page.getByLabel("Password").fill(randomBytes(12).toString("base64url"));
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();

    const scores: Record<string, number | null> = {};
    const failing: string[] = [];
    for (const [name, path] of SCREENS) {
      const result = await lighthouse(
        new URL(path, baseURL).href,
        { port: DEBUGGING_PORT, logLevel: "error", output: "json" },
        {
          extends: "lighthouse:default",
          settings: {
            onlyCategories: ["accessibility"],
            formFactor: "desktop",
            screenEmulation: { disabled: true },
            disableStorageReset: true,
          },
        },
      );
      if (result === undefined) throw new Error(`Lighthouse returned nothing for ${path}`);
      const { categories, audits, finalDisplayedUrl } = result.lhr;
      // Audited signed in: a lost session would land every screen on /login.
      expect(new URL(finalDisplayedUrl).pathname, `${name} stayed on ${path}`).toBe(path);
      scores[name] = categories["accessibility"]?.score ?? null;
      for (const audit of Object.values(audits)) {
        if (audit.score !== null && audit.score < 1 && audit.scoreDisplayMode === "binary") {
          failing.push(`${name}: ${audit.id} (${audit.title})`);
        }
      }
    }

    expect(failing).toEqual([]);
    expect(
      Object.values(scores).every((score) => score === 1),
      JSON.stringify(scores),
    ).toBe(true);
  } finally {
    await context.close();
    rmSync(profile, { recursive: true, force: true });
  }
});
