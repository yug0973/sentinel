/** /login and /register (§9.1). After signing in, the operator returns to where they were headed. */
import { MIN_PASSWORD_LENGTH } from "@sentinel/contract";
import { useState, type SubmitEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { ApiError, errorMessage } from "../api/client.js";
import { useSignIn } from "../api/hooks.js";
import { TextField } from "../components/Field.js";

/** Only same-app paths: a crafted ?next= must not send the operator off-site. */
export function safeNext(next: string | null): string {
  if (next === null || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) {
    return "/";
  }
  return next;
}

export function AuthPage({ mode }: { mode: "login" | "register" }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const signIn = useSignIn(mode);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const isLogin = mode === "login";
  const next = safeNext(params.get("next"));

  const fieldError = (field: string) =>
    signIn.error instanceof ApiError ? signIn.error.fieldError(field) : undefined;
  const formError =
    signIn.error !== null &&
    fieldError("email") === undefined &&
    fieldError("password") === undefined
      ? errorMessage(signIn.error)
      : undefined;

  const onSubmit = (event: SubmitEvent) => {
    event.preventDefault();
    signIn.mutate(
      { email, password },
      {
        onSuccess: () => {
          void navigate(next, { replace: true });
        },
      },
    );
  };

  return (
    <main id="main" className="flex min-h-screen items-center justify-center p-4">
      <div className="w-full max-w-sm">
        <p className="mb-6 flex items-center gap-2 text-lg font-semibold">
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
        </p>
        <h1 className="mb-1 text-2xl font-semibold tracking-tight">
          {isLogin ? "Sign in" : "Create your account"}
        </h1>
        <p className="mb-6 text-muted">
          {isLogin
            ? "Watch your services and hear about outages first."
            : "Add your first monitor in under a minute."}
        </p>
        <form onSubmit={onSubmit} className="panel flex flex-col gap-4 p-5" noValidate>
          <TextField
            label="Email"
            type="email"
            name="email"
            autoComplete="email"
            required
            value={email}
            error={fieldError("email")}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
          />
          <TextField
            label="Password"
            type="password"
            name="password"
            autoComplete={isLogin ? "current-password" : "new-password"}
            required
            minLength={isLogin ? undefined : MIN_PASSWORD_LENGTH}
            hint={isLogin ? undefined : `At least ${String(MIN_PASSWORD_LENGTH)} characters.`}
            value={password}
            error={fieldError("password")}
            onChange={(event) => {
              setPassword(event.target.value);
            }}
          />
          {formError !== undefined && (
            <p role="alert" className="text-sm text-down">
              {formError}
            </p>
          )}
          <button
            type="submit"
            className="btn btn-primary justify-center"
            disabled={signIn.isPending}
          >
            {signIn.isPending
              ? isLogin
                ? "Signing in…"
                : "Creating account…"
              : isLogin
                ? "Sign in"
                : "Create account"}
          </button>
        </form>
        <p className="mt-4 text-sm text-muted">
          {isLogin ? "New to Sentinel? " : "Already have an account? "}
          <Link
            to={{ pathname: isLogin ? "/register" : "/login", search: params.toString() }}
            className="text-accent underline-offset-2 hover:underline"
          >
            {isLogin ? "Create an account" : "Sign in"}
          </Link>
        </p>
      </div>
    </main>
  );
}
