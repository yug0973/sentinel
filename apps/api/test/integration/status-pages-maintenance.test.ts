/**
 * Status pages and maintenance windows (§7, §8.2): global slugs and custom
 * domains, monitors restricted to the page's project, and windows bounded in
 * time and scoped to the owner's monitors.
 */
import type { TestDatabase } from "@sentinel/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  clientFor,
  openDatabase,
  signUp,
  startHarness,
  type Client,
  type Harness,
} from "../support/harness.js";

interface StatusPage {
  id: string;
  slug: string;
  customDomain: string | null;
  published: boolean;
  theme: Record<string, string>;
  monitors: {
    monitorId: string;
    displayName: string;
    sortOrder: number;
    groupName: string | null;
  }[];
}
interface Window {
  id: string;
  title: string;
}
interface Problem {
  type: string;
  errors?: { path: string }[];
}

const HOUR_MS = 3_600_000;

let database: TestDatabase;
let harness: Harness;
let alice: Client;
let bob: Client;
let projectId: string;
let monitorId: string;

beforeAll(async () => {
  database = await openDatabase();
  harness = await startHarness(database);
});
afterAll(async () => {
  await harness.close();
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE users CASCADE");
  alice = clientFor(harness.app, (await signUp(harness.app)).cookie);
  bob = clientFor(harness.app, (await signUp(harness.app)).cookie);
  projectId = (await alice.post("/projects", { name: "Shop", slug: "shop" })).json<{ id: string }>()
    .id;
  monitorId = await createMonitor(projectId);
});

async function createMonitor(inProject: string, client: Client = alice): Promise<string> {
  const response = await client.post("/monitors", {
    projectId: inProject,
    name: "Checkout",
    type: "http",
    target: "https://shop.example.com/",
    intervalSeconds: 60,
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ id: string }>().id;
}

const iso = (offsetMs: number) => new Date(harness.clock.now.getTime() + offsetMs).toISOString();

describe("status pages", () => {
  it("creates a page with defaults and the monitors it shows", async () => {
    const response = await alice.post("/status-pages", {
      projectId,
      slug: "shop-status",
      title: "Shop status",
      monitors: [{ monitorId, displayName: "Checkout" }],
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      slug: "shop-status",
      description: "",
      url: "https://status.example.test/s/shop-status",
      customDomain: null,
      dnsTarget: "status.example.test",
      published: false,
      showUptimePercentage: true,
      showLatency: false,
      theme: {},
      monitors: [{ monitorId, displayName: "Checkout", sortOrder: 0, groupName: null }],
    });
    const listed = (await alice.get("/status-pages")).json<{ items: StatusPage[] }>();
    expect(listed.items.map((page) => page.slug)).toEqual(["shop-status"]);
    expect((await bob.get("/status-pages")).json<{ items: StatusPage[] }>().items).toEqual([]);
  });

  it("keeps slugs and custom domains globally unique", async () => {
    await alice.post("/status-pages", {
      projectId,
      slug: "taken",
      title: "A",
      customDomain: "Status.Example.com",
    });
    const bobProject = (await bob.post("/projects", { name: "Bob", slug: "bob" })).json<{
      id: string;
    }>().id;
    const sameSlug = await bob.post("/status-pages", {
      projectId: bobProject,
      slug: "taken",
      title: "B",
    });
    expect(sameSlug.statusCode).toBe(409);
    const sameDomain = await bob.post("/status-pages", {
      projectId: bobProject,
      slug: "bobs",
      title: "B",
      customDomain: "status.example.com",
    });
    expect(sameDomain.statusCode).toBe(409);
    expect(sameDomain.json<Problem>().type).toBe("/problems/conflict");

    const badDomain = await alice.post("/status-pages", {
      projectId,
      slug: "other",
      title: "C",
      customDomain: "https://status.example.com/",
    });
    expect(badDomain.statusCode).toBe(400);
  });

  it("shows only monitors from the page's own project", async () => {
    const otherProject = (await alice.post("/projects", { name: "Blog", slug: "blog" })).json<{
      id: string;
    }>().id;
    const blogMonitor = await createMonitor(otherProject);
    const response = await alice.post("/status-pages", {
      projectId,
      slug: "mixed",
      title: "Mixed",
      monitors: [{ monitorId: blogMonitor, displayName: "Blog" }],
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<Problem>().errors?.[0]?.path).toBe("body.monitors");
    expect((await alice.get("/status-pages")).json<{ items: StatusPage[] }>().items).toEqual([]);

    const duplicate = await alice.post("/status-pages", {
      projectId,
      slug: "dupe",
      title: "Dupe",
      monitors: [
        { monitorId, displayName: "A" },
        { monitorId, displayName: "B" },
      ],
    });
    expect(duplicate.statusCode).toBe(400);
    expect(
      (await bob.post("/status-pages", { projectId, slug: "x-y", title: "X" })).statusCode,
    ).toBe(404);
  });

  it("updates settings, theme and monitors; only the owner can", async () => {
    const page = (
      await alice.post("/status-pages", { projectId, slug: "shop-status", title: "Shop" })
    ).json<StatusPage>();
    const updated = await alice.patch(`/status-pages/${page.id}`, {
      published: true,
      theme: { accentColor: "#0a7cff", logoUrl: "https://cdn.example.com/logo.svg" },
      monitors: [{ monitorId, displayName: "Checkout API", sortOrder: 2, groupName: "Core" }],
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      published: true,
      title: "Shop",
      theme: { accentColor: "#0a7cff", logoUrl: "https://cdn.example.com/logo.svg" },
      monitors: [{ monitorId, displayName: "Checkout API", sortOrder: 2, groupName: "Core" }],
    });

    const insecureLogo = await alice.patch(`/status-pages/${page.id}`, {
      theme: { logoUrl: "http://cdn.example.com/logo.svg" },
    });
    expect(insecureLogo.statusCode).toBe(400);
    const unknownThemeKey = await alice.patch(`/status-pages/${page.id}`, {
      theme: { script: "alert(1)" },
    });
    expect(unknownThemeKey.statusCode).toBe(400);

    const renamed = (
      await alice.patch(`/status-pages/${page.id}`, { title: "New" })
    ).json<StatusPage>();
    expect(renamed.monitors).toHaveLength(1);

    expect((await bob.patch(`/status-pages/${page.id}`, { title: "Mine" })).statusCode).toBe(404);
    expect((await bob.delete(`/status-pages/${page.id}`)).statusCode).toBe(404);
    expect((await alice.delete(`/status-pages/${page.id}`)).statusCode).toBe(204);
    expect((await alice.delete(`/status-pages/${page.id}`)).statusCode).toBe(404);
  });
});

describe("maintenance windows", () => {
  it("schedules, lists and cancels windows on the owner's monitors", async () => {
    const response = await alice.post("/maintenance-windows", {
      monitorId,
      title: "Database upgrade",
      startsAt: iso(HOUR_MS),
      endsAt: iso(2 * HOUR_MS),
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      monitorId,
      title: "Database upgrade",
      startsAt: iso(HOUR_MS),
      endsAt: iso(2 * HOUR_MS),
    });
    const window = response.json<Window>();

    const listed = (await alice.get(`/maintenance-windows?monitorId=${monitorId}`)).json<{
      items: Window[];
    }>();
    expect(listed.items.map((entry) => entry.id)).toEqual([window.id]);
    expect((await bob.get("/maintenance-windows")).json<{ items: Window[] }>().items).toEqual([]);

    harness.clock.advance(3 * HOUR_MS);
    expect(
      (await alice.get("/maintenance-windows?current=true")).json<{ items: Window[] }>().items,
    ).toEqual([]);
    expect(
      (await alice.get("/maintenance-windows")).json<{ items: Window[] }>().items,
    ).toHaveLength(1);

    expect((await bob.delete(`/maintenance-windows/${window.id}`)).statusCode).toBe(404);
    expect((await alice.delete(`/maintenance-windows/${window.id}`)).statusCode).toBe(204);
    expect((await alice.delete(`/maintenance-windows/${window.id}`)).statusCode).toBe(404);
  });

  it.each([
    ["ends before it starts", 2 * HOUR_MS, HOUR_MS],
    ["already over", -2 * HOUR_MS, -HOUR_MS],
    ["longer than 30 days", HOUR_MS, 31 * 24 * HOUR_MS],
  ])("refuses a window that %s", async (_label, startOffset, endOffset) => {
    const response = await alice.post("/maintenance-windows", {
      monitorId,
      title: "Bad",
      startsAt: iso(startOffset),
      endsAt: iso(endOffset),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<Problem>().errors?.[0]?.path).toBe("body.endsAt");
  });

  it("refuses times without an offset and monitors the user does not own", async () => {
    const naive = await alice.post("/maintenance-windows", {
      monitorId,
      title: "Naive",
      startsAt: "2030-01-01T10:00:00",
      endsAt: "2030-01-01T11:00:00",
    });
    expect(naive.statusCode).toBe(400);
    const notMine = await bob.post("/maintenance-windows", {
      monitorId,
      title: "Sneaky",
      startsAt: iso(HOUR_MS),
      endsAt: iso(2 * HOUR_MS),
    });
    expect(notMine.statusCode).toBe(404);
  });
});
