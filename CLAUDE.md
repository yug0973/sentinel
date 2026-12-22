# Sentinel — Agent Working Context

Uptime monitoring, incident management, and public status pages. The full build
specification is the source of truth; this file carries its binding rules (§0)
and the conventions the codebase has settled on.

## Binding rules (spec §0)

1. **No placeholders.** Never write `// TODO`, `throw new Error("not implemented")`, stub returns, or mock data in committed code. If a module cannot be completed, stop and say so rather than committing a shell.
2. **One file at a time.** Complete a file fully — imports, types, logic, error handling, exports — before opening the next.
3. **Finish a module before moving on.** A module is finished when it compiles under strict TypeScript, its tests pass, and it is wired into the application that consumes it.
4. **Strict TypeScript.** `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`. `any` is forbidden outside `.d.ts` shims. Use `unknown` plus a Zod parse at every trust boundary.
5. **Validate at boundaries.** Every HTTP body, query string, env var, queue message and third-party response passes through a Zod schema. Types come from `z.infer`, never hand-written in parallel.
6. **Errors are values at domain boundaries.** Probe execution, notification delivery and other fallible I/O return a discriminated `Result<T, E>`. Exceptions are for programmer error and unrecoverable startup failures.
7. **Follow the phase order.** Do not begin a phase until the previous phase's acceptance criteria are demonstrably met.
8. **Write the test with the code.** A phase is not complete while its tests are missing.
9. **No secrets in the repo.** Configuration comes from env vars, parsed once at startup by `@sentinel/config`.
10. **Commit granularly** with conventional commits (`feat:`, `fix:`, `refactor:`, `test:`, `chore:`). One logical change per commit.

## Commands

```sh
pnpm install
pnpm dev:setup     # once: .env with fresh secrets, Docker services, migrations, demo account
pnpm dev           # every process, dashboard on :5173
pnpm lint          # eslint (type-aware) + prettier --check
pnpm typecheck     # tsc --noEmit in every package
pnpm test          # unit tests (vitest)
pnpm test:integration   # starts its own Postgres and Redis; needs Docker running
pnpm build
docker compose up -d --wait   # postgres:5432, redis:6379, probe-target:8080
```

## Documentation

`docs/ARCHITECTURE.md` describes the system, `docs/RUNBOOK.md` what to do when it
breaks, `docs/DECISIONS/` why it is built this way. A change to behaviour updates
them in the same pull request; a new significant choice gets a new record.

## Conventions

- **Workspace packages** export TypeScript source under the custom condition
  `@sentinel/source` and compiled `dist/` by default. `tsconfig.base.json` sets
  `customConditions` and each `vitest.config.ts` sets `resolve.conditions`, so
  typecheck and tests never need a prior build.
- **ESM with NodeNext resolution.** Relative imports carry a `.js` extension.
- **`process.env` is read only in `packages/config`.** ESLint enforces this.
  Everything else receives a `Config` from `loadConfig()`.
- **Logging** goes through `@sentinel/observability`'s `createLogger`; bind
  `requestId` / `runId` / `monitorId` with `withContext`. `console` is a lint error.
- **Metrics**: each process calls `createMetrics({ service })` for its own
  registry; never use prom-client's global registry.
- **Package layout**: `src/` (shipped), `test/` (vitest, `*.test.ts`),
  `tsconfig.json` (typecheck, includes tests), `tsconfig.build.json` (emit).
- **Probe target** (`tools/probe-target`): controllable HTTP server for tests.
  Import `createProbeTarget()` in-process, or drive the container via
  `PUT /__control` (`status`, `delayMs`, `body`, `mode: respond|hang|reset`,
  `redirectTo`), plus `/__redirect/:n` and `/__loop`.
