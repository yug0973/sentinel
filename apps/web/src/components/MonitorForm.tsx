/**
 * Monitor settings, for /monitors/new and the detail page's edit form.
 *
 * Validation is live and uses the API's own schema (the shared contract), so
 * the form can't accept what the server would refuse; whatever the server
 * still rejects (for example a header the probe forbids) is shown against
 * its field. "Test this check now" runs the probe once without saving.
 *
 * What most monitors need (a target, a name, how often, who to tell) is in
 * view; the rest has sound defaults and waits under "Advanced settings".
 */
import { HTTP_METHODS } from "@sentinel/core/domain";
import {
  createMonitorBodySchema,
  type Channel,
  type MonitorDetail,
  type ProbeTestResult,
} from "@sentinel/contract";
import { useMemo, useState, type SubmitEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { ApiError, errorMessage } from "../api/client.js";
import { useTestProbe } from "../api/hooks.js";
import { formatInterval, formatMs } from "../lib/format.js";
import { CheckboxField, FieldShell, SelectField, TextField } from "./Field.js";
import { OutcomeBadge } from "./Status.js";

export interface MonitorFormState {
  name: string;
  type: "http" | "keyword" | "tcp" | "ssl";
  target: string;
  method: (typeof HTTP_METHODS)[number];
  expectedStatusCodes: string;
  headers: string;
  body: string;
  keyword: string;
  keywordMatch: "contains" | "not_contains";
  intervalSeconds: string;
  timeoutMs: string;
  degradedLatencyMs: string;
  failureThreshold: string;
  recoveryThreshold: string;
  sslWarnDays: string;
  followRedirects: boolean;
  verifyTls: boolean;
  channels: Record<string, "degraded" | "down" | undefined>;
}

export const EMPTY_FORM: MonitorFormState = {
  name: "",
  type: "http",
  target: "",
  method: "GET",
  expectedStatusCodes: "200",
  headers: "",
  body: "",
  keyword: "",
  keywordMatch: "contains",
  intervalSeconds: "60",
  timeoutMs: "10000",
  degradedLatencyMs: "",
  failureThreshold: "3",
  recoveryThreshold: "2",
  sslWarnDays: "14",
  followRedirects: true,
  verifyTls: true,
  channels: {},
};

export function formFromMonitor(monitor: MonitorDetail): MonitorFormState {
  return {
    name: monitor.name,
    type: monitor.type,
    target: monitor.target,
    method: HTTP_METHODS.find((method) => method === monitor.method) ?? "GET",
    expectedStatusCodes: monitor.expectedStatusCodes.join(", "),
    headers: Object.entries(monitor.headers)
      .map(([name, value]) => `${name}: ${value}`)
      .join("\n"),
    body: monitor.body ?? "",
    keyword: monitor.keyword ?? "",
    keywordMatch: monitor.keywordMatch ?? "contains",
    intervalSeconds: String(monitor.intervalSeconds),
    timeoutMs: String(monitor.timeoutMs),
    degradedLatencyMs: monitor.degradedLatencyMs === null ? "" : String(monitor.degradedLatencyMs),
    failureThreshold: String(monitor.failureThreshold),
    recoveryThreshold: String(monitor.recoveryThreshold),
    sslWarnDays: String(monitor.sslWarnDays),
    followRedirects: monitor.followRedirects,
    verifyTls: monitor.verifyTls,
    channels: Object.fromEntries(
      monitor.channels.map((link) => [link.channelId, link.minSeverity]),
    ),
  };
}

/** "Name: value" per line; malformed lines are reported, not dropped. */
export function parseHeaders(text: string): {
  headers: Record<string, string>;
  bad: number | null;
} {
  const headers: Record<string, string> = {};
  const lines = text.split("\n");
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === "") continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return { headers, bad: index + 1 };
    headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return { headers, bad: null };
}

/** The settings kept under "Advanced settings", which opens itself when one needs attention. */
const ADVANCED_FIELDS = [
  "method",
  "expectedStatusCodes",
  "timeoutMs",
  "degradedLatencyMs",
  "failureThreshold",
  "recoveryThreshold",
  "headers",
  "body",
  "followRedirects",
  "verifyTls",
] as const satisfies readonly (keyof MonitorFormState)[];

const INTERVALS = [30, 60, 300, 900, 1_800, 3_600, 21_600, 86_400];

/** The usual intervals, plus the monitor's own if it was set to something else through the API. */
export function intervalOptions(current: string): { value: string; label: string }[] {
  const seconds = Number(current);
  const all =
    Number.isInteger(seconds) && seconds > 0 && !INTERVALS.includes(seconds)
      ? [...INTERVALS, seconds].sort((a, b) => a - b)
      : INTERVALS;
  return all.map((value) => ({ value: String(value), label: formatInterval(value) }));
}

/** A name to start from: "https://www.shop.example.com/x" → "shop.example.com". */
export function suggestName(target: string): string {
  const host = /^(?:https?:\/\/)?([^/?#:\s]+\.[^/?#:\s]+)/i.exec(target.trim())?.[1] ?? "";
  return host.replace(/^www\./i, "").toLowerCase();
}

const FIELD_NAMES = new Set<string>(Object.keys(EMPTY_FORM));

const toInt = (value: string) => (value.trim() === "" ? Number.NaN : Number(value.trim()));

/** The request body for the settings, without project and channels. */
export function settingsPayload(form: MonitorFormState) {
  const http = form.type === "http" || form.type === "keyword";
  return {
    name: form.name,
    type: form.type,
    target: form.target,
    method: http ? form.method : "GET",
    headers: http ? parseHeaders(form.headers).headers : {},
    body: http && form.body !== "" ? form.body : null,
    expectedStatusCodes: http
      ? form.expectedStatusCodes
          .split(/[\s,]+/)
          .filter((code) => code !== "")
          .map(Number)
      : [200],
    keyword: form.type === "keyword" && form.keyword !== "" ? form.keyword : null,
    keywordMatch: form.type === "keyword" ? form.keywordMatch : null,
    intervalSeconds: toInt(form.intervalSeconds),
    timeoutMs: toInt(form.timeoutMs),
    degradedLatencyMs: form.degradedLatencyMs.trim() === "" ? null : toInt(form.degradedLatencyMs),
    failureThreshold: toInt(form.failureThreshold),
    recoveryThreshold: toInt(form.recoveryThreshold),
    sslWarnDays: toInt(form.sslWarnDays),
    followRedirects: form.followRedirects,
    verifyTls: form.verifyTls,
  };
}

export function channelsPayload(form: MonitorFormState) {
  return Object.entries(form.channels).flatMap(([channelId, minSeverity]) =>
    minSeverity === undefined ? [] : [{ channelId, minSeverity }],
  );
}

/** Field → message, from the contract plus the rules it can't express alone. */
export function validateForm(form: MonitorFormState): Record<string, string> {
  const errors: Record<string, string> = {};
  const parsed = createMonitorBodySchema.safeParse({
    projectId: "00000000-0000-4000-8000-000000000000",
    ...settingsPayload(form),
  });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = String(issue.path[0] ?? "form");
      errors[field] ??= issue.message;
    }
  }
  const headers = parseHeaders(form.headers);
  if (headers.bad !== null)
    errors["headers"] = `Line ${String(headers.bad)} needs the form "Name: value".`;
  if (form.type === "keyword" && form.keyword.trim() === "") {
    errors["keyword"] = "Enter the text to look for in the response.";
  }
  if (form.target.trim() === "") {
    errors["target"] =
      form.type === "tcp"
        ? "Enter a host and port, such as db.example.com:5432."
        : "Enter what to check.";
  }
  if (form.name.trim() === "")
    errors["name"] = "Give the monitor a name you'll recognise in alerts.";
  return errors;
}

const TARGET_HINT: Record<MonitorFormState["type"], string> = {
  http: "The full URL, such as https://shop.example.com/health.",
  keyword: "The URL whose response should (or shouldn't) contain the keyword.",
  tcp: "A host and port, such as db.example.com:5432.",
  ssl: "A host, with :port if it isn't 443. Warns before the certificate expires.",
};

function ProbeResult({ result }: { result: ProbeTestResult }) {
  return (
    <div role="status" className="panel flex flex-col gap-1 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <OutcomeBadge outcome={result.outcome} />
        {result.statusCode !== null && <span className="num">HTTP {result.statusCode}</span>}
        <span className="num">{formatMs(result.latencyMs)}</span>
      </div>
      {result.message !== null && <p className="text-muted">{result.message}</p>}
      {result.outcome === "degraded" && (
        <p className="text-muted">It worked, but took longer than your slow threshold.</p>
      )}
    </div>
  );
}

export function MonitorForm({
  initial,
  channels,
  projectField,
  submitLabel,
  pendingLabel,
  submitting,
  submitError,
  onSubmit,
  onCancel,
}: {
  initial: MonitorFormState;
  channels: readonly Channel[];
  /** The project chooser, on the create form only. */
  projectField?: ReactNode;
  submitLabel: string;
  pendingLabel: string;
  submitting: boolean;
  submitError: unknown;
  onSubmit: (form: MonitorFormState) => void;
  onCancel?: () => void;
}) {
  const [form, setForm] = useState(initial);
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [submitted, setSubmitted] = useState(false);
  const test = useTestProbe();
  const errors = useMemo(() => validateForm(form), [form]);
  const http = form.type === "http" || form.type === "keyword";
  /** Until the operator names the monitor, its name follows the target. */
  const [nameEdited, setNameEdited] = useState(initial.name !== "");
  const [advancedOpen, setAdvancedOpen] = useState(() =>
    ADVANCED_FIELDS.some((field) => initial[field] !== EMPTY_FORM[field]),
  );
  const advancedInvalid = ADVANCED_FIELDS.some(
    (field) =>
      (submitted && errors[field] !== undefined) ||
      (submitError instanceof ApiError && submitError.fieldError(field) !== undefined),
  );

  const set = <K extends keyof MonitorFormState>(key: K, value: MonitorFormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };
  const touch = (field: string) => () => {
    setTouched((current) => new Set(current).add(field));
  };
  const errorFor = (field: string): string | undefined => {
    const server = submitError instanceof ApiError ? submitError.fieldError(field) : undefined;
    if (server !== undefined) return server;
    return submitted || touched.has(field) ? errors[field] : undefined;
  };
  const text = (field: keyof MonitorFormState) => ({
    value: form[field] as string,
    onChange: (event: { target: { value: string } }) => {
      set(field, event.target.value as never);
    },
    onBlur: touch(field),
    error: errorFor(field),
  });

  const handleSubmit = (event: SubmitEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (Object.keys(errors).length === 0) onSubmit(form);
  };

  const runTest = () => {
    setSubmitted(true);
    if (Object.keys(errors).length > 0) return;
    const {
      name: _name,
      intervalSeconds: _i,
      failureThreshold: _f,
      recoveryThreshold: _r,
      ...probe
    } = settingsPayload(form);
    test.mutate(probe);
  };

  // Shown under the buttons unless every server complaint already sits against its field.
  const serverFieldErrors =
    submitError instanceof ApiError ? (submitError.problem.errors ?? []) : [];
  const allOnFields =
    serverFieldErrors.length > 0 &&
    serverFieldErrors.every((error) =>
      FIELD_NAMES.has(error.path.replace(/^body\./, "").split(".")[0] ?? ""),
    );
  const formLevelError =
    submitError !== null && submitError !== undefined && !allOnFields
      ? errorMessage(submitError)
      : undefined;

  return (
    <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-8">
      <fieldset className="flex flex-col gap-4">
        <legend className="mb-2 text-lg font-semibold">What to check</legend>
        {projectField}
        <SelectField
          label="Check type"
          value={form.type}
          onChange={(event) => {
            set("type", event.target.value as MonitorFormState["type"]);
          }}
          options={[
            { value: "http", label: "HTTP: the URL answers with an expected status" },
            { value: "keyword", label: "Keyword: the response contains (or lacks) some text" },
            { value: "tcp", label: "TCP: a port accepts connections" },
            { value: "ssl", label: "SSL: the certificate is valid and not about to expire" },
          ]}
        />
        <TextField
          label={form.type === "tcp" ? "Host and port" : form.type === "ssl" ? "Host" : "URL"}
          hint={TARGET_HINT[form.type]}
          inputMode="url"
          spellCheck={false}
          autoComplete="off"
          {...text("target")}
          onChange={(event) => {
            set("target", event.target.value);
            if (!nameEdited) set("name", suggestName(event.target.value));
          }}
        />
        {form.type === "keyword" && (
          <div className="grid gap-4 sm:grid-cols-[1fr_14rem]">
            <TextField label="Keyword" spellCheck={false} {...text("keyword")} />
            <SelectField
              label="Pass when the response"
              value={form.keywordMatch}
              onChange={(event) => {
                set("keywordMatch", event.target.value as MonitorFormState["keywordMatch"]);
              }}
              options={[
                { value: "contains", label: "contains it" },
                { value: "not_contains", label: "doesn't contain it" },
              ]}
            />
          </div>
        )}
        <TextField
          label="Name"
          hint="Shown on the overview and in alerts."
          autoComplete="off"
          {...text("name")}
          onChange={(event) => {
            setNameEdited(true);
            set("name", event.target.value);
          }}
          onFocus={(event) => {
            // A suggestion is there to be typed over.
            if (!nameEdited) event.target.select();
          }}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <SelectField
            label="Check every"
            value={form.intervalSeconds}
            error={errorFor("intervalSeconds")}
            onChange={(event) => {
              set("intervalSeconds", event.target.value);
            }}
            options={intervalOptions(form.intervalSeconds)}
          />
          {form.type === "ssl" && (
            <TextField
              label="Warn days before expiry"
              type="number"
              min={1}
              max={365}
              {...text("sslWarnDays")}
            />
          )}
        </div>
      </fieldset>

      <fieldset className="flex flex-col gap-3">
        <legend className="mb-2 text-lg font-semibold">Who hears about it</legend>
        {channels.length === 0 ? (
          <p className="text-muted">
            No one yet. <Link to="/channels">Add a channel</Link>, such as Telegram or email, to be
            told when this monitor fails. It opens incidents either way.
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {channels.map((channel) => {
              const severity = form.channels[channel.id];
              return (
                <li key={channel.id} className="flex flex-wrap items-center gap-3">
                  <CheckboxField
                    label={channel.name}
                    checked={severity !== undefined}
                    onChange={(checked) => {
                      set("channels", {
                        ...form.channels,
                        [channel.id]: checked ? "degraded" : undefined,
                      });
                    }}
                  />
                  {severity !== undefined && (
                    <select
                      aria-label={`When to notify ${channel.name}`}
                      className="input w-auto py-1 text-sm"
                      value={severity}
                      onChange={(event) => {
                        set("channels", {
                          ...form.channels,
                          [channel.id]: event.target.value as "degraded" | "down",
                        });
                      }}
                    >
                      <option value="degraded">Slowdowns and outages</option>
                      <option value="down">Outages only</option>
                    </select>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>

      <details
        className="panel"
        open={advancedOpen || advancedInvalid}
        onToggle={(event) => {
          setAdvancedOpen(event.currentTarget.open);
        }}
      >
        <summary className="cursor-pointer px-4 py-3">
          <span className="font-semibold">Advanced settings</span>
          <span className="mt-0.5 block text-sm text-muted">
            An incident opens after {form.failureThreshold || "–"} failed checks in a row.
            {http && ` Expects status ${form.expectedStatusCodes || "–"}.`}
          </span>
        </summary>
        <div className="flex flex-col gap-4 border-t border-line p-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField
              label="Failures before an incident"
              type="number"
              min={1}
              max={100}
              hint="More means fewer false alarms, but later alerts."
              {...text("failureThreshold")}
            />
            <TextField
              label="Successes before recovery"
              type="number"
              min={1}
              max={100}
              {...text("recoveryThreshold")}
            />
            <TextField
              label="Timeout (ms)"
              type="number"
              min={1}
              max={30000}
              hint="Up to 30000, which is 30 seconds."
              {...text("timeoutMs")}
            />
            <TextField
              label="Slow above (ms)"
              type="number"
              min={1}
              hint="Optional. Slower checks count as degraded."
              {...text("degradedLatencyMs")}
            />
          </div>
          {http && (
            <div className="grid gap-4 sm:grid-cols-[10rem_1fr]">
              <SelectField
                label="Method"
                value={form.method}
                onChange={(event) => {
                  set("method", event.target.value as MonitorFormState["method"]);
                }}
                options={HTTP_METHODS.map((method) => ({ value: method, label: method }))}
              />
              <TextField
                label="Expected status codes"
                hint="Comma-separated, such as 200, 204."
                inputMode="numeric"
                {...text("expectedStatusCodes")}
              />
            </div>
          )}
          {http && (
            <>
              <FieldShell
                label="Headers"
                hint="One per line, such as Authorization: Bearer …"
                error={errorFor("headers")}
              >
                {({ id, describedBy }) => (
                  <textarea
                    id={id}
                    aria-describedby={describedBy}
                    aria-invalid={errorFor("headers") !== undefined}
                    className="input min-h-20 font-[inherit]"
                    spellCheck={false}
                    value={form.headers}
                    onChange={(event) => {
                      set("headers", event.target.value);
                    }}
                    onBlur={touch("headers")}
                  />
                )}
              </FieldShell>
              <FieldShell
                label="Request body"
                hint="Sent as is; leave empty for none."
                error={errorFor("body")}
              >
                {({ id, describedBy }) => (
                  <textarea
                    id={id}
                    aria-describedby={describedBy}
                    className="input min-h-20"
                    spellCheck={false}
                    value={form.body}
                    onChange={(event) => {
                      set("body", event.target.value);
                    }}
                  />
                )}
              </FieldShell>
              <CheckboxField
                label="Follow redirects"
                hint="Up to 5 hops, each one checked against the same safety rules."
                checked={form.followRedirects}
                onChange={(checked) => {
                  set("followRedirects", checked);
                }}
              />
              <CheckboxField
                label="Verify the TLS certificate"
                checked={form.verifyTls}
                onChange={(checked) => {
                  set("verifyTls", checked);
                }}
              />
            </>
          )}
        </div>
      </details>

      <div className="flex flex-col gap-3">
        {test.data !== undefined && <ProbeResult result={test.data} />}
        {test.error !== null && (
          <p role="alert" className="text-sm text-down">
            {errorMessage(test.error)}
          </p>
        )}
        {formLevelError !== undefined && (
          <p role="alert" className="text-sm text-down">
            {formLevelError}
          </p>
        )}
        {submitted && Object.keys(errors).length > 0 && (
          <p role="alert" className="text-sm text-down">
            Fix the highlighted fields to continue.
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? pendingLabel : submitLabel}
          </button>
          <button type="button" className="btn" onClick={runTest} disabled={test.isPending}>
            {test.isPending ? "Testing…" : "Test this check now"}
          </button>
          {onCancel !== undefined && (
            <button type="button" className="btn" onClick={onCancel}>
              Cancel
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
