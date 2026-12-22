# 9. Roll up days from raw results, not from hours

**Status:** accepted. Differs from the original specification.

## Context

Raw results are kept for 7 days and summarised into hourly and daily tables. The
specification built each day from its 24 hourly rows, which is less work.

## Decision

Build both from raw results. Counts can be added up, but percentiles cannot: the
average of 24 hourly p95 values is not the day's p95, and one quiet, slow hour
would distort it.

## Rejected

- **Daily from hourly.** Cheaper, and quietly wrong for latency.
- **Mergeable sketches** such as t-digest. Correct within a known error, but they
  need a Postgres extension that hosted databases may not offer.

## Consequences

- Daily percentiles are exact, and a test compares them with a direct
  computation over the raw rows.
- The daily job reads a full day of results. Raw data therefore has to outlive
  it, so partitions are dropped only once a daily rollup has succeeded.
