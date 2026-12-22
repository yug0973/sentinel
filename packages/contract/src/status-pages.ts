/** Status pages (§7, §8.2) and maintenance windows (§5.5). */
import { z } from "zod";
import { slugSchema, timestampSchema } from "./primitives.js";

export const statusPageThemeSchema = z
  .strictObject({
    accentColor: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, { error: 'must be a hex colour such as "#0a7cff"' })
      .optional(),
    logoUrl: z
      .url({ protocol: /^https$/, error: "must be an https URL" })
      .max(2048)
      .optional(),
  })
  .meta({ id: "StatusPageTheme" });

/** Input copy: absent keys stay absent, as the stored theme expects. */
const themeInputSchema = statusPageThemeSchema.transform((theme) => {
  const kept: { accentColor?: string; logoUrl?: string } = {};
  if (theme.accentColor !== undefined) kept.accentColor = theme.accentColor;
  if (theme.logoUrl !== undefined) kept.logoUrl = theme.logoUrl;
  return kept;
});

export const shownMonitorsSchema = z
  .array(
    z.object({
      monitorId: z.uuid(),
      displayName: z.string().trim().min(1).max(200),
      sortOrder: z.int().min(0).max(10_000).default(0),
      groupName: z.string().trim().min(1).max(100).nullable().default(null),
    }),
  )
  .max(100)
  .refine((entries) => new Set(entries.map((entry) => entry.monitorId)).size === entries.length, {
    error: "each monitor may appear once",
  })
  .describe("Replaces the monitors shown. Each must belong to the page's project.");

const statusPageSettingFields = {
  slug: slugSchema,
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000),
  customDomain: z
    .hostname({ error: "must be a hostname such as status.example.com" })
    .max(253)
    .transform((value) => value.toLowerCase())
    .nullable(),
  published: z.boolean(),
  showUptimePercentage: z.boolean(),
  showLatency: z.boolean(),
  theme: themeInputSchema,
};

export const createStatusPageBodySchema = z.object({
  projectId: z.uuid(),
  slug: statusPageSettingFields.slug,
  title: statusPageSettingFields.title,
  description: statusPageSettingFields.description.default(""),
  customDomain: statusPageSettingFields.customDomain.default(null),
  published: statusPageSettingFields.published.default(false),
  showUptimePercentage: statusPageSettingFields.showUptimePercentage.default(true),
  showLatency: statusPageSettingFields.showLatency.default(false),
  theme: statusPageSettingFields.theme.default({}),
  monitors: shownMonitorsSchema.default([]),
});

export const patchStatusPageBodySchema = z
  .object(statusPageSettingFields)
  .partial()
  .extend({ monitors: shownMonitorsSchema.optional() });

export const statusPageSchema = z
  .object({
    id: z.uuid(),
    projectId: z.uuid(),
    slug: z.string(),
    title: z.string(),
    description: z.string(),
    url: z.string().describe("Where the page is served, once published."),
    customDomain: z.string().nullable(),
    customDomainVerifiedAt: timestampSchema.nullable(),
    dnsTarget: z.string().describe("The hostname a custom domain's CNAME record must point to."),
    published: z.boolean(),
    showUptimePercentage: z.boolean(),
    showLatency: z.boolean(),
    theme: statusPageThemeSchema,
    monitors: z.array(
      z.object({
        monitorId: z.uuid(),
        displayName: z.string(),
        sortOrder: z.int(),
        groupName: z.string().nullable(),
      }),
    ),
    createdAt: timestampSchema,
  })
  .meta({ id: "StatusPage" });

// ─── Maintenance windows ─────────────────────────────────────────────────────

export const MAX_MAINTENANCE_WINDOW_DAYS = 30;

export const maintenanceQuerySchema = z.object({
  monitorId: z.uuid().optional(),
  current: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true")
    .describe("Only windows that have not yet ended."),
});

export const createMaintenanceBodySchema = z.object({
  monitorId: z.uuid(),
  title: z.string().trim().min(1).max(200),
  startsAt: timestampSchema,
  endsAt: timestampSchema,
});

export const maintenanceWindowSchema = z
  .object({
    id: z.uuid(),
    monitorId: z.uuid(),
    title: z.string(),
    startsAt: timestampSchema,
    endsAt: timestampSchema,
    createdAt: timestampSchema,
  })
  .meta({ id: "MaintenanceWindow" });

export type StatusPage = z.infer<typeof statusPageSchema>;
export type MaintenanceWindow = z.infer<typeof maintenanceWindowSchema>;
