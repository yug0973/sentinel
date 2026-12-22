/** /settings (§9.1): time zone, password, and the devices signed in. */
import { MIN_PASSWORD_LENGTH } from "@sentinel/contract";
import { useMemo, useState, type SubmitEvent } from "react";
import { useNavigate } from "react-router";
import { ApiError, errorMessage } from "../api/client.js";
import {
  useChangePassword,
  useRevokeSession,
  useSessions,
  useUpdateTimezone,
} from "../api/hooks.js";
import { useUser } from "../components/AppShell.js";
import { LoadError, Loading, PageHeader, useToast } from "../components/Feedback.js";
import { SelectField, TextField } from "../components/Field.js";
import { formatAgo, formatTime } from "../lib/format.js";

/** A short device description from a User-Agent: "Firefox on Windows". */
export function describeDevice(userAgent: string | null): string {
  if (userAgent === null || userAgent === "") return "Unknown device";
  const browser = userAgent.includes("Edg/")
    ? "Edge"
    : userAgent.includes("Firefox/")
      ? "Firefox"
      : userAgent.includes("Chrome/")
        ? "Chrome"
        : userAgent.includes("Safari/")
          ? "Safari"
          : null;
  const system = userAgent.includes("Windows")
    ? "Windows"
    : userAgent.includes("iPhone") || userAgent.includes("iPad")
      ? "iOS"
      : userAgent.includes("Mac OS X")
        ? "macOS"
        : userAgent.includes("Android")
          ? "Android"
          : userAgent.includes("Linux")
            ? "Linux"
            : null;
  if (browser === null && system === null) return userAgent.slice(0, 60);
  return [browser ?? "Browser", system === null ? null : `on ${system}`].filter(Boolean).join(" ");
}

function TimezoneSection() {
  const user = useUser();
  const update = useUpdateTimezone();
  const toast = useToast();
  const zones = useMemo(() => {
    const all = Intl.supportedValuesOf("timeZone");
    return all.includes(user.timezone) ? all : [user.timezone, ...all];
  }, [user.timezone]);
  const [zone, setZone] = useState(user.timezone);
  const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;

  return (
    <section aria-labelledby="tz" className="panel flex flex-col gap-3 p-5">
      <h2 id="tz" className="text-lg font-semibold">
        Time zone
      </h2>
      <p className="text-muted">Times across the dashboard are shown in this zone.</p>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          update.mutate(zone, {
            onSuccess: () => {
              toast.info(`Times now show in ${zone}.`);
            },
            onError: toast.error,
          });
        }}
      >
        <div className="min-w-64 flex-1">
          <SelectField
            label="Zone"
            value={zone}
            onChange={(event) => {
              setZone(event.target.value);
            }}
            options={zones.map((value) => ({ value, label: value.replaceAll("_", " ") }))}
          />
        </div>
        <button
          type="submit"
          className="btn btn-primary"
          disabled={update.isPending || zone === user.timezone}
        >
          {update.isPending ? "Saving…" : "Save time zone"}
        </button>
        {detected !== zone && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              setZone(detected);
            }}
          >
            Use this device's zone ({detected})
          </button>
        )}
      </form>
    </section>
  );
}

function PasswordSection() {
  const change = useChangePassword();
  const toast = useToast();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const mismatch = confirm !== "" && confirm !== next ? "The two new passwords differ." : undefined;
  const fieldError = (field: string) =>
    change.error instanceof ApiError ? change.error.fieldError(field) : undefined;

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    if (mismatch !== undefined || next.length < MIN_PASSWORD_LENGTH) return;
    change.mutate(
      { currentPassword: current, newPassword: next },
      {
        onSuccess: () => {
          setCurrent("");
          setNext("");
          setConfirm("");
          toast.info("Password changed. Your other devices were signed out.");
        },
      },
    );
  };

  return (
    <section aria-labelledby="pw" className="panel flex flex-col gap-3 p-5">
      <h2 id="pw" className="text-lg font-semibold">
        Password
      </h2>
      <form onSubmit={submit} className="flex max-w-md flex-col gap-4" noValidate>
        <TextField
          label="Current password"
          type="password"
          autoComplete="current-password"
          value={current}
          error={fieldError("currentPassword")}
          onChange={(event) => {
            setCurrent(event.target.value);
          }}
        />
        <TextField
          label="New password"
          type="password"
          autoComplete="new-password"
          hint={`At least ${String(MIN_PASSWORD_LENGTH)} characters. Other devices are signed out.`}
          value={next}
          error={fieldError("newPassword")}
          onChange={(event) => {
            setNext(event.target.value);
          }}
        />
        <TextField
          label="Repeat new password"
          type="password"
          autoComplete="new-password"
          value={confirm}
          error={mismatch}
          onChange={(event) => {
            setConfirm(event.target.value);
          }}
        />
        {change.error !== null &&
          fieldError("currentPassword") === undefined &&
          fieldError("newPassword") === undefined && (
            <p role="alert" className="text-sm text-down">
              {errorMessage(change.error)}
            </p>
          )}
        <button
          type="submit"
          className="btn btn-primary self-start"
          disabled={
            change.isPending ||
            current === "" ||
            next.length < MIN_PASSWORD_LENGTH ||
            next !== confirm
          }
        >
          {change.isPending ? "Changing…" : "Change password"}
        </button>
      </form>
    </section>
  );
}

function SessionsSection() {
  const user = useUser();
  const sessions = useSessions();
  const revoke = useRevokeSession();
  const toast = useToast();
  const navigate = useNavigate();

  return (
    <section aria-labelledby="sessions" className="panel flex flex-col gap-3 p-5">
      <h2 id="sessions" className="text-lg font-semibold">
        Signed-in devices
      </h2>
      <p className="text-muted">
        Sign out any device you don't recognise, then change your password.
      </p>
      {sessions.isPending ? (
        <Loading what="devices" />
      ) : sessions.isError ? (
        <LoadError error={sessions.error} onRetry={() => void sessions.refetch()} />
      ) : (
        <ul className="divide-y divide-line">
          {sessions.data.map((session) => (
            <li key={session.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div>
                <p className="font-medium">
                  {describeDevice(session.userAgent)}
                  {session.current && (
                    <span className="ml-2 text-sm font-normal text-muted">(this device)</span>
                  )}
                </p>
                <p className="num text-sm text-muted">
                  {session.ip ?? "Unknown address"}, signed in{" "}
                  {formatTime(session.createdAt, user.timezone)}, last active{" "}
                  {formatAgo(session.lastUsedAt)}
                </p>
              </div>
              <button
                type="button"
                className="btn"
                disabled={revoke.isPending}
                onClick={() => {
                  revoke.mutate(session.id, {
                    onSuccess: () => {
                      if (session.current) void navigate("/login");
                      else toast.info("Device signed out.");
                    },
                    onError: toast.error,
                  });
                }}
              >
                {session.current ? "Sign out" : "Sign out device"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function SettingsPage() {
  return (
    <>
      <PageHeader title="Settings" />
      <div className="flex max-w-3xl flex-col gap-6">
        <TimezoneSection />
        <PasswordSection />
        <SessionsSection />
      </div>
    </>
  );
}
