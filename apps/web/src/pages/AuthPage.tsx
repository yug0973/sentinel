/** /login and /register (§9.1). After signing in, the operator returns to where they were headed. */
import { MIN_PASSWORD_LENGTH } from "@sentinel/contract";
import { useState, type SubmitEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { ApiError, errorMessage } from "../api/client.js";
import { useSignIn } from "../api/hooks.js";
import { TRACE_PATH, Wordmark } from "../components/Brand.js";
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
    <main id="main" className="grid min-h-screen lg:grid-cols-[minmax(26rem,2fr)_3fr]">
      <div className="mx-auto flex w-full max-w-sm flex-col justify-center px-4 py-10">
        <div className="mb-10">
          <Wordmark size={30} />
        </div>
        <h1 className="mb-1 text-3xl font-semibold tracking-[-0.025em]">
          {isLogin ? "Sign in" : "Create your account"}
        </h1>
        <p className="mb-6 text-muted">
          {isLogin
            ? "Watch your services and hear about outages first."
            : "Add your first monitor in under a minute."}
        </p>
        <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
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
        <p className="mt-6 text-sm text-muted">
          {isLogin ? "New to Sentinel? " : "Already have an account? "}
          <Link
            to={{ pathname: isLogin ? "/register" : "/login", search: params.toString() }}
            className="text-accent underline-offset-2 hover:underline"
          >
            {isLogin ? "Create an account" : "Sign in"}
          </Link>
        </p>
      </div>
      <div
        aria-hidden="true"
        className="m-3 ml-0 hidden items-center overflow-hidden rounded-2xl border border-line bg-surface lg:flex"
      >
        {/* The mark as a long trace: steady, one drop, steady again. */}
        <svg viewBox="-20 0 72 34" className="w-full text-ink" fill="none" stroke="currentColor">
          <path
            d={`M-40 17H5${TRACE_PATH.slice("M5 17".length)}H72`}
            strokeWidth="0.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="18" cy="23" r="1.6" className="fill-down" fillOpacity="0.2" stroke="none" />
          <circle cx="18" cy="23" r="0.65" className="fill-down" stroke="none" />
        </svg>
      </div>
    </main>
  );
}
