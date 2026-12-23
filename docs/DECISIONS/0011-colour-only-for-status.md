# 11. Use colour only for status

**Status:** accepted

## Context

The dashboard is opened to answer one question: is anything wrong? When buttons,
links and charts are coloured too, a red or amber mark has to compete with them.

## Decision

The interface is neutral grey in both themes. Green, amber and red appear only
where they mean up, degraded or down. Buttons and links use the text colour, and
links are underlined. Every status also has its own shape and a word, so nothing
depends on seeing the colour.

The public status page follows the same rule.

## Rejected

- **A brand accent colour.** More recognisable, but one more colour on screen
  that means nothing during an outage.
- **Colouring latency by speed.** What counts as slow differs per monitor, and
  the degraded status already says it.

## Consequences

- A problem is the most visible thing on the page.
- Charts with several lines tell them apart by weight and dashes instead.
- A new feature cannot use green, amber or red for anything but a status.
