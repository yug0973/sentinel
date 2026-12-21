/**
 * @sentinel/contract — the API's wire format (§8), shared by the API, which
 * validates and serialises with it, and the dashboard, which builds requests
 * and parses responses with it. Browser-safe: Zod and core vocabularies only.
 */
export * from "./primitives.js";
export * from "./auth.js";
export * from "./projects.js";
export * from "./incidents.js";
export * from "./monitors.js";
export * from "./channels.js";
export * from "./status-pages.js";
