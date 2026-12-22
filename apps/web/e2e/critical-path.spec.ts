/**
 * Phase 7's acceptance path, entirely through the UI: create a monitor,
 * watch it go down, acknowledge the incident, watch it recover. Every screen
 * visited is checked with axe against WCAG 2.1 A and AA. Alongside, the
 * public status page showing the monitor reports the outage and the
 * recovery (§11.4).
 */
import { randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const PROBE_TARGET = "http://localhost:8080";
/** The API serves public status pages itself, at /s/:slug. */
const STATUS_BASE = "http://localhost:3000/s";
/** The worker reaches the probe target over loopback, as PROBE_ALLOW_CIDRS permits. */
const MONITOR_URL = "http://127.0.0.1:8080/";
/** Checks run every 30 s; detection and recovery each take two in a row, then a poll. */
const STATE_CHANGE_TIMEOUT = 150_000;

async function expectAccessible(page: Page, screen: string): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const summary = violations.map(
    (violation) =>
      `${violation.id}: ${violation.help} at ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`,
  );
  expect(summary, `axe violations on ${screen}`).toEqual([]);
}

async function publicPage(request: APIRequestContext, slug: string): Promise<string> {
  const response = await request.get(`${STATUS_BASE}/${slug}`);
  expect(response.status()).toBe(200);
  return response.text();
}

async function setProbeTarget(request: APIRequestContext, status: number): Promise<void> {
  const response = await request.put(`${PROBE_TARGET}/__control`, {
    data: { mode: "respond", status, delayMs: 0 },
  });
  expect(response.ok()).toBe(true);
}

test.afterEach(async ({ request }) => {
  await setProbeTarget(request, 200);
});

test("a monitor is created, goes down, is acknowledged and recovers", async ({ page, request }) => {
  const run = randomBytes(4).toString("hex");
  const monitorName = `Checkout ${run}`;
  const statusSlug = `e2e-${run}`;
  await setProbeTarget(request, 200);

  await test.step("register", async () => {
    await page.goto("/register");
    await expectAccessible(page, "register");
    await page.getByLabel("Email").fill(`e2e-${run}@example.test`);
    await page.getByLabel("Password").fill(randomBytes(12).toString("base64url"));
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.getByRole("heading", { name: "Nothing is being watched yet" })).toBeVisible();
    await expectAccessible(page, "overview, empty");
  });

  await test.step("create a monitor, testing it first", async () => {
    await page.getByRole("link", { name: "New monitor" }).first().click();
    await expect(page.getByRole("heading", { name: "New monitor" })).toBeVisible();
    await page.getByLabel("Project name").fill(`E2E ${run}`);
    await page.getByLabel("URL").fill(MONITOR_URL);
    await page.getByLabel("Name", { exact: true }).fill(monitorName);
    await page.getByLabel("Check every").selectOption("30");
    await page.getByText("Advanced settings").click();
    await page.getByLabel("Failures before an incident").fill("2");
    await page.getByLabel("Successes before recovery").fill("2");
    await page.getByRole("button", { name: "Test this check now" }).click();
    await expect(page.getByRole("status").filter({ hasText: "HTTP 200" })).toContainText("Success");
    await expectAccessible(page, "new monitor");
    await page.getByRole("button", { name: "Create monitor" }).click();
    await expect(page.getByRole("heading", { name: monitorName })).toBeVisible();
  });

  await test.step("publish a status page showing it", async () => {
    // Through the API with the browser's session; the status pages screen has its own checks.
    const monitorId = new URL(page.url()).pathname.split("/").at(-1) ?? "";
    const monitor = await page.request.get(`/api/v1/monitors/${monitorId}`);
    expect(monitor.ok()).toBe(true);
    const { projectId } = (await monitor.json()) as { projectId: string };
    const created = await page.request.post("/api/v1/status-pages", {
      data: {
        projectId,
        slug: statusSlug,
        title: `E2E ${run}`,
        published: true,
        monitors: [{ monitorId, displayName: monitorName }],
      },
    });
    expect(created.status()).toBe(201);
  });

  await test.step("see it come up", async () => {
    await expect(page.getByRole("main").getByText("Up", { exact: true }).first()).toBeVisible({
      timeout: STATE_CHANGE_TIMEOUT,
    });
    await expectAccessible(page, "monitor detail");
  });

  await test.step("see it go down and open an incident", async () => {
    await setProbeTarget(request, 500);
    await page.getByRole("link", { name: "Overview" }).click();
    const pinned = page.getByRole("region", { name: "Open incidents" });
    await expect(pinned.getByText(`${monitorName} is down`)).toBeVisible({
      timeout: STATE_CHANGE_TIMEOUT,
    });
    await expect(pinned).toContainText("status 500");
    await expectAccessible(page, "overview, incident open");
    const html = await publicPage(request, statusSlug);
    expect(html).toContain("Major outage");
    expect(html).toContain(`${monitorName}: outage`);
  });

  await test.step("acknowledge it", async () => {
    await page.getByRole("link", { name: `${monitorName} is down` }).click();
    await expect(page.getByRole("heading", { name: `${monitorName} outage` })).toBeVisible();
    await expectAccessible(page, "incident detail");
    await page.getByRole("button", { name: "Acknowledge" }).click();
    await expect(page.getByText("Open, acknowledged")).toBeVisible();
    await expect(page.getByText("Acknowledged; reminders stopped")).toBeVisible();
    await expect(page.getByRole("button", { name: "Acknowledge" })).toHaveCount(0);
  });

  await test.step("see it recover", async () => {
    await setProbeTarget(request, 200);
    await expect(page.getByText("Resolved", { exact: true }).first()).toBeVisible({
      timeout: STATE_CHANGE_TIMEOUT,
    });
    await page.getByRole("link", { name: "Overview" }).click();
    await expect(page.getByRole("region", { name: "Open incidents" })).toHaveCount(0);
    const html = await publicPage(request, statusSlug);
    expect(html).toContain("All systems operational");
    expect(html).toContain("Past incidents");
    expect(html).toContain(`${monitorName}: outage`);
  });
});

test("every screen passes axe in both themes", async ({ page }) => {
  const run = randomBytes(4).toString("hex");
  await page.goto("/register");
  await page.getByLabel("Email").fill(`e2e-axe-${run}@example.test`);
  await page.getByLabel("Password").fill(randomBytes(12).toString("base64url"));
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();

  const screens = [
    ["Overview", "/"],
    ["Incidents", "/incidents"],
    ["Channels", "/channels"],
    ["Status pages", "/status-pages"],
    ["Settings", "/settings"],
    ["New monitor", "/monitors/new"],
  ] as const;

  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((value) => {
      localStorage.setItem("sentinel.theme", value);
    }, theme);
    for (const [title, path] of screens) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
      await expectAccessible(page, `${title} (${theme})`);
    }
  }

  await page.goto("/channels");
  await page.getByRole("button", { name: "Add channel" }).first().click();
  await expect(page.getByRole("dialog", { name: "Add a channel" })).toBeVisible();
  await expectAccessible(page, "add channel dialog (light)");
  await page.keyboard.press("Escape");

  await page.goto("/");
  await page.keyboard.press("?");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
  await expectAccessible(page, "shortcuts dialog (light)");
  await page.keyboard.press("Escape");
  await page.keyboard.press("g");
  await page.keyboard.press("i");
  await expect(page).toHaveURL(/\/incidents$/);
});
