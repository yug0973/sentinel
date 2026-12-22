/**
 * The embeddable uptime badge (§10): a shields.io-style SVG reading
 * `uptime | 99.94%`, coloured by threshold. GitHub serves README images
 * through its camo proxy, which accepts self-contained SVG, so the badge
 * carries no fonts, links or scripts: shapes and text only.
 */
import { formatUptime } from "@sentinel/core";
import { escapeMarkup as e } from "./markup.js";

const LABEL = "uptime";
const HEIGHT = 20;
const PADDING = 6;

/** Verdana 11px advance widths, the font shields.io measures with; anything else counts as 7. */
const CHAR_WIDTHS: Readonly<Record<string, number>> = {
  " ": 3.5,
  ".": 3.5,
  "%": 12,
  "–": 7,
  a: 6.6,
  d: 6.8,
  e: 6.6,
  i: 3,
  m: 10.7,
  n: 7,
  o: 6.7,
  p: 6.8,
  t: 4.3,
  u: 7,
};

export function textWidth(text: string): number {
  let width = 0;
  for (const char of text) width += CHAR_WIDTHS[char] ?? 7;
  return Math.ceil(width);
}

/** Shields' own scale: brightgreen, green, yellow, orange, red; grey without data. */
export function badgeColour(ratio: number | null): string {
  if (ratio === null) return "#9f9f9f";
  if (ratio >= 0.999) return "#4c1";
  if (ratio >= 0.99) return "#97ca00";
  if (ratio >= 0.97) return "#dfb317";
  if (ratio >= 0.95) return "#fe7d37";
  return "#e05d44";
}

export function renderBadge(ratio: number | null): string {
  const value = ratio === null ? "no data" : formatUptime(ratio);
  const labelWidth = textWidth(LABEL) + PADDING * 2;
  const valueWidth = textWidth(value) + PADDING * 2;
  const width = labelWidth + valueWidth;
  const labelX = labelWidth / 2;
  const valueX = labelWidth + valueWidth / 2;
  const text = `${LABEL}: ${value}`;
  const caption = (x: number, content: string) =>
    `<text x="${String(x)}" y="15" fill="#010101" fill-opacity=".3">${e(content)}</text><text x="${String(x)}" y="14">${e(content)}</text>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(HEIGHT)}" role="img" aria-label="${e(text)}"><title>${e(text)}</title><linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient><clipPath id="r"><rect width="${String(width)}" height="${String(HEIGHT)}" rx="3" fill="#fff"/></clipPath><g clip-path="url(#r)"><rect width="${String(labelWidth)}" height="${String(HEIGHT)}" fill="#555"/><rect x="${String(labelWidth)}" width="${String(valueWidth)}" height="${String(HEIGHT)}" fill="${badgeColour(ratio)}"/><rect width="${String(width)}" height="${String(HEIGHT)}" fill="url(#s)"/></g><g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">${caption(labelX, LABEL)}${caption(valueX, value)}</g></svg>`;
}
