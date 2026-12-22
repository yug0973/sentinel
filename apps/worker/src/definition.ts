/**
 * Maps a probe job's monitor settings to a validated probe definition. The
 * probe package knows nothing of monitors; this is the only translation.
 */
import { err, ok, type Result } from "@sentinel/core";
import { parseHostPort, probeDefinitionSchema, type ProbeDefinition } from "@sentinel/probe";
import type { ProbeJobMonitor } from "@sentinel/queue";

const DEFAULT_TLS_PORT = 443;

function hostPortFor(monitor: ProbeJobMonitor): Result<{ host: string; port: number }, string> {
  const parsed = parseHostPort(monitor.target);
  if (parsed !== null) return ok(parsed);
  // An ssl monitor may name just a host; TLS defaults to 443.
  if (monitor.type === "ssl") {
    const withPort = parseHostPort(`${monitor.target}:${DEFAULT_TLS_PORT}`);
    if (withPort !== null) return ok(withPort);
  }
  return err(`target ${JSON.stringify(monitor.target)} is not host:port`);
}

export function toProbeDefinition(monitor: ProbeJobMonitor): Result<ProbeDefinition, string> {
  let candidate: unknown;
  switch (monitor.type) {
    case "http":
    case "keyword": {
      const http = {
        url: monitor.target,
        method: monitor.method,
        headers: monitor.headers,
        body: monitor.body,
        expectedStatusCodes: monitor.expectedStatusCodes,
        followRedirects: monitor.followRedirects,
        verifyTls: monitor.verifyTls,
        timeoutMs: monitor.timeoutMs,
      };
      candidate =
        monitor.type === "http"
          ? { type: "http", ...http }
          : {
              type: "keyword",
              ...http,
              keyword: monitor.keyword,
              keywordMatch: monitor.keywordMatch,
            };
      break;
    }
    case "tcp":
    case "ssl": {
      const target = hostPortFor(monitor);
      if (!target.ok) return target;
      candidate =
        monitor.type === "tcp"
          ? { type: "tcp", ...target.value, timeoutMs: monitor.timeoutMs }
          : {
              type: "ssl",
              ...target.value,
              timeoutMs: monitor.timeoutMs,
              sslWarnDays: monitor.sslWarnDays,
            };
      break;
    }
  }
  const parsed = probeDefinitionSchema.safeParse(candidate);
  if (parsed.success) return ok(parsed.data);
  return err(
    parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; "),
  );
}
