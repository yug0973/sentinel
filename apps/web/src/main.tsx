/**
 * Entry point. A 401 from any request means the session ended (expired, or
 * revoked from another device): the cache is dropped and the operator is
 * sent to sign in, then brought back.
 */
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router";
import { ApiError, isUnauthenticated } from "./api/client.js";
import { ToastProvider } from "./components/Feedback.js";
import { routes } from "./router.js";
import "./styles.css";

const router = createBrowserRouter(routes);

function onUnauthenticated(error: unknown) {
  if (!isUnauthenticated(error)) return;
  const { pathname, search } = router.state.location;
  if (pathname === "/login" || pathname === "/register") return;
  queryClient.clear();
  const next = `${pathname}${search}`;
  void router.navigate(next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`, {
    replace: true,
  });
}

const queryClient: QueryClient = new QueryClient({
  queryCache: new QueryCache({ onError: onUnauthenticated }),
  mutationCache: new MutationCache({ onError: onUnauthenticated }),
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      // Client errors (4xx) don't fix themselves; network blips and 5xx get retried.
      retry: (failures, error) =>
        failures < 3 && !(error instanceof ApiError && error.status >= 400 && error.status < 500),
    },
  },
});

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element");

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RouterProvider router={router} />
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
