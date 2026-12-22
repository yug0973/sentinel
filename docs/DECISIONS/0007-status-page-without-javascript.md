# 7. Render the public status page without JavaScript

**Status:** accepted

## Context

People open a status page during an outage, often on a poor connection. It should
be the most dependable page in the system.

## Decision

The API renders the page as one HTML response with inline CSS and SVG. There is
no JavaScript and no other request, and the page stays under 15 KB. It reads
only rollup tables, and can be cached for 30 seconds and served stale for five
minutes while it is refreshed.

## Rejected

- **A route in the dashboard app.** Simple to add, but the reader would need the
  whole bundle and a working API before seeing anything.
- **Static files built on every change.** Would outlive the API, but adds a
  publishing pipeline and storage.

## Consequences

- It works with JavaScript disabled, and tests hold it to the size limit and to
  100 in every Lighthouse category.
- It does not update by itself; readers reload.
- It is served by the thing it reports on. If the API is down and nothing has
  cached the page, it is down too.
