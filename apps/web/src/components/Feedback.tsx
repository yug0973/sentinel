/**
 * Loading, failure, emptiness and toasts. Empty states say what to do next
 * (§9.2); failures say what happened and offer a retry.
 */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { errorMessage } from "../api/client.js";
import { StatusGlyph } from "./Status.js";

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="mb-7 flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-3xl font-semibold tracking-[-0.025em] text-balance">{title}</h1>
        {description !== undefined && <p className="mt-1 max-w-prose text-muted">{description}</p>}
      </div>
      {actions !== undefined && <div className="flex flex-wrap gap-2">{actions}</div>}
    </header>
  );
}

export function Loading({ what }: { what: string }) {
  return (
    <p role="status" className="py-12 text-center text-muted">
      Loading {what}…
    </p>
  );
}

export function LoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <div role="alert" className="panel flex flex-wrap items-center justify-between gap-3 p-4">
      <p>{errorMessage(error)}</p>
      <button type="button" className="btn" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section className="panel flex flex-col items-start gap-3 p-8">
      <h2 className="text-lg font-semibold">{title}</h2>
      <div className="max-w-prose text-muted">{children}</div>
      {action}
    </section>
  );
}

// ─── Toasts ──────────────────────────────────────────────────────────────────

interface Toast {
  readonly id: number;
  readonly message: string;
  readonly tone: "info" | "error";
}

const ToastContext = createContext<((message: string, tone?: Toast["tone"]) => void) | null>(null);

const TOAST_MS = 5_000;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(0);

  const push = useCallback((message: string, tone: Toast["tone"] = "info") => {
    const id = next.current++;
    setToasts((current) => [...current.slice(-2), { id, message, tone }]);
    setTimeout(() => {
      setToasts((current) => current.filter((toast) => toast.id !== id));
    }, TOAST_MS);
  }, []);

  const value = useMemo(() => push, [push]);

  return (
    <ToastContext value={value}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed right-4 bottom-20 z-50 md:bottom-4 flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2"
      >
        {toasts.map((toast) => (
          <p
            key={toast.id}
            role={toast.tone === "error" ? "alert" : "status"}
            className={`panel pointer-events-auto flex items-start gap-2.5 px-4 py-3 shadow-lg ${
              toast.tone === "error" ? "border-down" : ""
            }`}
          >
            {toast.tone === "error" && (
              <span className="mt-1.5">
                <StatusGlyph tone="down" />
              </span>
            )}
            {toast.message}
          </p>
        ))}
      </div>
    </ToastContext>
  );
}

export function useToast() {
  const push = useContext(ToastContext);
  if (push === null) throw new Error("useToast outside ToastProvider");
  return useMemo(
    () => ({
      info: (message: string) => {
        push(message, "info");
      },
      error: (error: unknown) => {
        push(errorMessage(error), "error");
      },
    }),
    [push],
  );
}
