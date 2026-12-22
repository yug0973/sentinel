/** Every screen of §9.1, and the page title each one sets. */
import { useEffect, type ReactNode } from "react";
import { Link, isRouteErrorResponse, useRouteError, type RouteObject } from "react-router";
import { errorMessage } from "./api/client.js";
import { AppShell } from "./components/AppShell.js";
import { EmptyState } from "./components/Feedback.js";
import { AuthPage } from "./pages/AuthPage.js";
import { OverviewPage } from "./pages/Overview.js";

/** Sets document.title, so each screen is announced and tabs are distinguishable. */
function Titled({ title, children }: { title: string; children: ReactNode }) {
  useEffect(() => {
    document.title = `${title} – Sentinel`;
  }, [title]);
  return children;
}

function NotFound() {
  return (
    <Titled title="Not found">
      <EmptyState
        title="There's nothing at this address"
        action={
          <Link to="/" className="btn">
            Go to the overview
          </Link>
        }
      >
        Check the link, or use the navigation to find what you were looking for.
      </EmptyState>
    </Titled>
  );
}

function RouteError() {
  const error = useRouteError();
  return (
    <main id="main" className="mx-auto max-w-xl p-8">
      <EmptyState
        title="This screen failed to load"
        action={
          <button
            type="button"
            className="btn"
            onClick={() => {
              window.location.reload();
            }}
          >
            Reload
          </button>
        }
      >
        {isRouteErrorResponse(error)
          ? `${String(error.status)} ${error.statusText}`
          : errorMessage(error)}
      </EmptyState>
    </main>
  );
}

const page = (title: string, element: ReactNode) => <Titled title={title}>{element}</Titled>;

/**
 * Screens other than sign-in and the overview load on first visit, so the
 * chart library and forms aren't part of the first download.
 */
const lazyPage =
  (title: string, load: () => Promise<() => ReactNode>) =>
  async (): Promise<{ element: ReactNode }> => {
    const Screen = await load();
    return { element: page(title, <Screen />) };
  };

export const routes: RouteObject[] = [
  {
    path: "/login",
    element: page("Sign in", <AuthPage mode="login" />),
    errorElement: <RouteError />,
  },
  {
    path: "/register",
    element: page("Create account", <AuthPage mode="register" />),
    errorElement: <RouteError />,
  },
  {
    element: <AppShell />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: page("Overview", <OverviewPage />) },
      {
        path: "monitors/new",
        lazy: lazyPage(
          "New monitor",
          async () => (await import("./pages/MonitorNew.js")).MonitorNewPage,
        ),
      },
      {
        path: "monitors/:id",
        lazy: lazyPage(
          "Monitor",
          async () => (await import("./pages/MonitorDetail.js")).MonitorDetailPage,
        ),
      },
      {
        path: "incidents",
        lazy: lazyPage(
          "Incidents",
          async () => (await import("./pages/Incidents.js")).IncidentsPage,
        ),
      },
      {
        path: "incidents/:id",
        lazy: lazyPage(
          "Incident",
          async () => (await import("./pages/IncidentDetail.js")).IncidentDetailPage,
        ),
      },
      {
        path: "channels",
        lazy: lazyPage("Channels", async () => (await import("./pages/Channels.js")).ChannelsPage),
      },
      {
        path: "status-pages",
        lazy: lazyPage(
          "Status pages",
          async () => (await import("./pages/StatusPages.js")).StatusPagesPage,
        ),
      },
      {
        path: "settings",
        lazy: lazyPage("Settings", async () => (await import("./pages/Settings.js")).SettingsPage),
      },
      { path: "*", element: <NotFound /> },
    ],
  },
];
