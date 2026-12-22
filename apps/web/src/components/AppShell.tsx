/**
 * The signed-in frame: a navigation rail, a skip link, keyboard shortcuts and
 * their help. Signed-out visitors are sent to /login and brought back after.
 */
import { useCallback, useState } from "react";
import type { User } from "@sentinel/contract";
import {
  Navigate,
  NavLink,
  Outlet,
  ScrollRestoration,
  useLocation,
  useNavigate,
  useOutletContext,
} from "react-router";
import { isUnauthenticated } from "../api/client.js";
import { useMe, useSignOut } from "../api/hooks.js";
import { SHORTCUTS, useShortcuts } from "../lib/shortcuts.js";
import { useTheme } from "../lib/theme.js";
import { Dialog } from "./Dialog.js";
import { LoadError, Loading } from "./Feedback.js";

const NAV = [
  { to: "/", label: "Overview", end: true },
  { to: "/incidents", label: "Incidents", end: false },
  { to: "/channels", label: "Channels", end: false },
  { to: "/status-pages", label: "Status pages", end: false },
  { to: "/settings", label: "Settings", end: false },
] as const;

/** The signed-in user, for any page inside the shell. */
export function useUser(): User {
  return useOutletContext<User>();
}

/** Router state that asks the overview to focus its search box. */
export interface FocusSearchState {
  readonly focusSearch: number;
}

function Wordmark() {
  return (
    <span className="flex items-center gap-2 text-lg font-semibold tracking-tight">
      <svg width="22" height="22" viewBox="0 0 32 32" aria-hidden="true">
        <rect width="32" height="32" rx="7" fill="var(--raised)" />
        <path
          d="M5 17h6l3-8 4 14 3-6h6"
          fill="none"
          stroke="var(--accent)"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      Sentinel
    </span>
  );
}

export function AppShell() {
  const me = useMe();
  const location = useLocation();
  const navigate = useNavigate();
  const signOut = useSignOut();
  const [theme, setTheme] = useTheme();
  const [helpOpen, setHelpOpen] = useState(false);

  const onShortcut = useCallback(
    (keys: string) => {
      switch (keys) {
        case "g o":
          void navigate("/");
          break;
        case "g i":
          void navigate("/incidents");
          break;
        case "g c":
          void navigate("/channels");
          break;
        case "g s":
          void navigate("/settings");
          break;
        case "n":
          void navigate("/monitors/new");
          break;
        case "/": {
          const state: FocusSearchState = { focusSearch: Date.now() };
          void navigate("/", { state });
          break;
        }
        case "?":
          setHelpOpen(true);
          break;
      }
    },
    [navigate],
  );
  useShortcuts(onShortcut);

  if (me.isPending) return <Loading what="your account" />;
  if (me.isError) {
    if (isUnauthenticated(me.error)) {
      const next = `${location.pathname}${location.search}`;
      return (
        <Navigate
          to={next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`}
          replace
        />
      );
    }
    return (
      <main className="mx-auto max-w-xl p-8">
        <LoadError error={me.error} onRetry={() => void me.refetch()} />
      </main>
    );
  }

  return (
    <div className="min-h-screen md:grid md:grid-cols-[13.5rem_1fr]">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded focus:bg-accent focus:px-3 focus:py-2 focus:text-accent-ink"
      >
        Skip to content
      </a>
      <aside className="border-b border-line bg-surface md:sticky md:top-0 md:h-screen md:border-r md:border-b-0">
        <div className="flex h-full flex-col gap-4 p-4">
          <Wordmark />
          <nav aria-label="Main">
            <ul className="flex flex-wrap gap-1 md:flex-col">
              {NAV.map((item) => (
                <li key={item.to}>
                  <NavLink
                    to={item.to}
                    end={item.end}
                    className={({ isActive }) =>
                      `block rounded-md px-3 py-1.5 ${
                        isActive ? "bg-raised font-semibold text-ink" : "text-muted hover:text-ink"
                      }`
                    }
                  >
                    {item.label}
                  </NavLink>
                </li>
              ))}
            </ul>
          </nav>
          <div className="mt-auto flex flex-col gap-2 text-sm">
            <p className="truncate text-muted" title={me.data.email}>
              {me.data.email}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="btn"
                aria-pressed={theme === "light"}
                onClick={() => {
                  setTheme(theme === "dark" ? "light" : "dark");
                }}
              >
                {theme === "dark" ? "Light theme" : "Dark theme"}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  signOut.mutate(undefined, { onSettled: () => void navigate("/login") });
                }}
              >
                Sign out
              </button>
            </div>
            <button
              type="button"
              className="self-start text-muted underline-offset-2 hover:underline"
              onClick={() => {
                setHelpOpen(true);
              }}
            >
              Keyboard shortcuts <kbd className="ml-1 rounded border border-line px-1">?</kbd>
            </button>
          </div>
        </div>
      </aside>
      <main id="main" tabIndex={-1} className="min-w-0 px-4 py-6 outline-none md:px-8">
        <div className="mx-auto max-w-6xl">
          <Outlet context={me.data} />
          <ScrollRestoration />
        </div>
      </main>
      <Dialog
        open={helpOpen}
        onClose={() => {
          setHelpOpen(false);
        }}
        title="Keyboard shortcuts"
      >
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2">
          {SHORTCUTS.map((shortcut) => (
            <div key={shortcut.keys} className="contents">
              <dt>
                {shortcut.keys.split(" ").map((key) => (
                  <kbd
                    key={key}
                    className="mr-1 rounded border border-line bg-raised px-1.5 py-0.5"
                  >
                    {key}
                  </kbd>
                ))}
              </dt>
              <dd className="text-muted">{shortcut.description}</dd>
            </div>
          ))}
        </dl>
        <div className="mt-5 flex justify-end">
          <button
            type="button"
            className="btn"
            onClick={() => {
              setHelpOpen(false);
            }}
          >
            Close
          </button>
        </div>
      </Dialog>
    </div>
  );
}
