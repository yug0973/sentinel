/**
 * The signed-in frame: a navigation rail (on phones, a tab bar within thumb's
 * reach), a skip link, keyboard shortcuts and their help. Signed-out visitors are sent to /login and brought back after.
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
import { useMe, useOpenIncidentCount, useSignOut } from "../api/hooks.js";
import { SHORTCUTS, useShortcuts } from "../lib/shortcuts.js";
import { useTheme } from "../lib/theme.js";
import { Dialog } from "./Dialog.js";
import { LoadError, Loading } from "./Feedback.js";
import { Icon, type IconName } from "./Icons.js";

const NAV: readonly { to: string; label: string; icon: IconName }[] = [
  { to: "/", label: "Overview", icon: "overview" },
  { to: "/incidents", label: "Incidents", icon: "incidents" },
  { to: "/channels", label: "Channels", icon: "channels" },
  { to: "/status-pages", label: "Status pages", icon: "statusPages" },
  { to: "/settings", label: "Settings", icon: "settings" },
];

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

/** The number beside "Incidents" while any are open. */
function OpenCount({ count, className = "" }: { count: number; className?: string }) {
  if (count === 0) return null;
  return (
    <span
      className={`num min-w-5 rounded-full bg-down px-1.5 text-center text-xs leading-5 font-semibold text-ground ${className}`}
    >
      {count}
      <span className="sr-only"> open</span>
    </span>
  );
}

/** Mounted only when signed in, so the count is never asked for without a session. */
function RailNav() {
  const openIncidents = useOpenIncidentCount();
  return (
    <nav aria-label="Main">
      <ul className="flex flex-col gap-0.5">
        {NAV.map((item) => (
          <li key={item.to}>
            <NavLink to={item.to} end={item.to === "/"} className="nav-link">
              <Icon name={item.icon} />
              {item.label}
              {item.to === "/incidents" && <OpenCount count={openIncidents} className="ml-auto" />}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function TabBar() {
  const openIncidents = useOpenIncidentCount();
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      <ul className="grid grid-cols-5">
        {NAV.map((item) => (
          <li key={item.to}>
            <NavLink
              to={item.to}
              end={item.to === "/"}
              className={({ isActive }) =>
                `nav-link relative h-14 flex-col justify-center gap-1 rounded-none px-0 text-xs whitespace-nowrap ${isActive ? "bg-transparent" : ""}`
              }
            >
              <Icon name={item.icon} />
              {item.label}
              {item.to === "/incidents" && (
                <OpenCount count={openIncidents} className="absolute top-1 left-1/2 ml-1.5" />
              )}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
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

  const themeLabel = theme === "dark" ? "Light theme" : "Dark theme";
  const themeIcon: IconName = theme === "dark" ? "sun" : "moon";
  const toggleTheme = () => {
    setTheme(theme === "dark" ? "light" : "dark");
  };
  const leave = () => {
    signOut.mutate(undefined, { onSettled: () => void navigate("/login") });
  };

  return (
    <div className="min-h-screen md:grid md:grid-cols-[13.5rem_1fr]">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded focus:bg-accent focus:px-3 focus:py-2 focus:text-accent-ink"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-30 flex items-center border-b border-line bg-surface py-1 pr-1 pl-4 md:hidden">
        <Wordmark />
        <div className="ml-auto flex">
          <button type="button" className="icon-btn" aria-label={themeLabel} onClick={toggleTheme}>
            <Icon name={themeIcon} />
          </button>
          <button type="button" className="icon-btn" aria-label="Sign out" onClick={leave}>
            <Icon name="signOut" />
          </button>
        </div>
      </header>
      <aside className="hidden border-r border-line bg-surface md:sticky md:top-0 md:block md:h-screen">
        <div className="flex h-full flex-col gap-5 overflow-y-auto p-4">
          <Wordmark />
          <RailNav />
          <div className="mt-auto flex flex-col gap-0.5 border-t border-line pt-3 text-sm">
            <p className="truncate px-2.5 pb-1 text-muted" title={me.data.email}>
              {me.data.email}
            </p>
            <button type="button" className="nav-link" onClick={toggleTheme}>
              <Icon name={themeIcon} />
              {themeLabel}
            </button>
            <button type="button" className="nav-link" onClick={leave}>
              <Icon name="signOut" />
              Sign out
            </button>
            <button
              type="button"
              className="nav-link"
              onClick={() => {
                setHelpOpen(true);
              }}
            >
              <kbd className="grid size-5 place-items-center rounded border border-line text-xs">
                ?
              </kbd>
              Keyboard shortcuts
            </button>
          </div>
        </div>
      </aside>
      <main
        id="main"
        tabIndex={-1}
        className="min-w-0 px-4 pt-6 pb-24 outline-none md:px-8 md:pb-10"
      >
        <div className="mx-auto max-w-6xl">
          <Outlet context={me.data} />
          <ScrollRestoration />
        </div>
      </main>
      <TabBar />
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
