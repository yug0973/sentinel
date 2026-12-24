/**
 * HTTP caching and content negotiation shared by everything the API serves
 * as a document rather than JSON: status pages, feeds, badges and the
 * dashboard's static files.
 */

export type Encoding = "br" | "gzip" | "identity";

/** The best encoding the client accepts; q=0 refuses one, even where "*" would allow it. */
export function negotiateEncoding(header: string | undefined): Encoding {
  const accepted = new Set<string>();
  const refusedNames = new Set<string>();
  for (const part of (header ?? "").split(",")) {
    const [name = "", ...params] = part.trim().toLowerCase().split(";");
    const refused = params.some((param) => /^\s*q=0(\.0*)?\s*$/.test(param));
    if (name !== "") (refused ? refusedNames : accepted).add(name);
  }
  if (accepted.has("br")) return "br";
  if (accepted.has("gzip") || (accepted.has("*") && !refusedNames.has("gzip"))) return "gzip";
  return "identity";
}

/** True when If-None-Match names this ETag; weak comparison, as RFC 9110 asks for If-None-Match. */
export function matchesEtag(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
}
