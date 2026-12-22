# 8. Use session cookies on a single origin, not JWTs

**Status:** accepted

## Context

The dashboard needs to know who is signed in, and signing out should mean it.

## Decision

A session is a random token in an `HttpOnly`, `SameSite=Lax` cookie. The database
stores a keyed hash of it. The API serves the dashboard's files itself, so both
share one origin.

## Rejected

- **JWTs.** They avoid a database read, but cannot be revoked before they expire
  without keeping a list on the server, which is a session table again.
- **Tokens in local storage.** Readable by any script that gets onto the page.
- **The dashboard on a separate domain.** Needs cross-site cookies and CORS, and
  gains nothing at this size.

## Consequences

- Signing out, or changing a password, takes effect immediately.
- Every request reads the session from the database.
- Changing `SESSION_SECRET` signs everyone out.
- There is no CORS configuration to get wrong, and cross-site requests carry no
  cookie.
