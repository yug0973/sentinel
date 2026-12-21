/**
 * Probe definitions: everything a probe needs to run, and nothing about
 * where the monitor is stored or how the job was delivered. Definitions cross
 * the queue boundary, so they are Zod schemas and types are inferred.
 */
import { isIP } from "node:net";
import { HTTP_METHODS, KEYWORD_MATCHES } from "@sentinel/core";
import { z } from "zod";

/** §4.2: hard ceiling on a single probe, DNS and every redirect hop included. */
export const MAX_TIMEOUT_MS = 30_000;
export const DEFAULT_TIMEOUT_MS = 10_000;
/** §4.1: redirects followed before the probe fails with redirect_loop. */
export const MAX_REDIRECTS = 5;

const timeoutMs = z.int().min(1).max(MAX_TIMEOUT_MS);

/** Header names per RFC 9110 token; values without CR/LF (no header injection). */
const headerName = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, "invalid header name");
const headerValue = z
  .string()
  .max(8192)
  .regex(/^[^\r\n\0]*$/, "header value contains CR, LF or NUL");

/** Hop-by-hop and framing headers that the client controls, never the monitor owner. */
export const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const headers = z
  .record(headerName, headerValue)
  .refine(
    (record) => Object.keys(record).every((name) => !FORBIDDEN_HEADERS.has(name.toLowerCase())),
    { error: `headers may not set ${[...FORBIDDEN_HEADERS].join(", ")}` },
  );

/** The address guard re-checks the scheme on every hop; this rejects bad input early. */
const httpUrl = z.url({ protocol: /^https?$/ }).max(2048);

const httpFields = {
  url: httpUrl,
  method: z.enum(HTTP_METHODS),
  headers,
  body: z
    .string()
    .max(64 * 1024)
    .nullable(),
  expectedStatusCodes: z.array(z.int().min(100).max(599)).min(1).max(100),
  followRedirects: z.boolean(),
  verifyTls: z.boolean(),
  timeoutMs,
};

export const httpDefinitionSchema = z.object({ type: z.literal("http"), ...httpFields }).strict();

export const keywordDefinitionSchema = z
  .object({
    type: z.literal("keyword"),
    ...httpFields,
    keyword: z.string().min(1).max(1024),
    keywordMatch: z.enum(KEYWORD_MATCHES),
  })
  .strict();

const host = z
  .string()
  .min(1)
  .max(253)
  .refine((value) => isIP(value) !== 0 || z.regexes.hostname.test(value), "invalid host");
const port = z.int().min(1).max(65_535);

export const tcpDefinitionSchema = z
  .object({ type: z.literal("tcp"), host, port, timeoutMs })
  .strict();

export const sslDefinitionSchema = z
  .object({
    type: z.literal("ssl"),
    host,
    port,
    timeoutMs,
    /** The probe fails when the certificate expires within this many days. */
    sslWarnDays: z.int().min(0).max(365),
  })
  .strict();

export const probeDefinitionSchema = z.discriminatedUnion("type", [
  httpDefinitionSchema,
  keywordDefinitionSchema,
  tcpDefinitionSchema,
  sslDefinitionSchema,
]);

export type HttpDefinition = z.infer<typeof httpDefinitionSchema>;
export type KeywordDefinition = z.infer<typeof keywordDefinitionSchema>;
export type TcpDefinition = z.infer<typeof tcpDefinitionSchema>;
export type SslDefinition = z.infer<typeof sslDefinitionSchema>;
export type ProbeDefinition = z.infer<typeof probeDefinitionSchema>;

export interface HostPort {
  readonly host: string;
  readonly port: number;
}

/**
 * Parses a tcp/ssl monitor target: "host:port", "1.2.3.4:port" or
 * "[2001:db8::1]:port". Returns null when the target is not of that shape.
 */
export function parseHostPort(target: string): HostPort | null {
  const match = /^(?:\[([0-9A-Fa-f:.]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(target.trim());
  if (match === null) return null;
  const hostText = match[1] ?? match[2];
  const portText = match[3];
  if (hostText === undefined || portText === undefined) return null;
  if (match[1] !== undefined && isIP(hostText) !== 6) return null;
  const parsed = z.object({ host, port }).safeParse({
    host: hostText.toLowerCase(),
    port: Number.parseInt(portText, 10),
  });
  return parsed.success ? parsed.data : null;
}
