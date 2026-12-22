/**
 * Keyboard shortcuts (§9.2): `g o` overview, `g i` incidents, `/` search,
 * `?` help. Two-key sequences must finish within a second. Keys typed into
 * a field, or held with a modifier, are never shortcuts.
 */
import { useEffect } from "react";

export interface Shortcut {
  /** Space-separated keys, e.g. "g o" or "/". */
  readonly keys: string;
  readonly description: string;
}

export const SHORTCUTS: readonly Shortcut[] = [
  { keys: "g o", description: "Go to the overview" },
  { keys: "g i", description: "Go to incidents" },
  { keys: "g c", description: "Go to channels" },
  { keys: "g s", description: "Go to settings" },
  { keys: "n", description: "New monitor" },
  { keys: "/", description: "Search monitors" },
  { keys: "?", description: "Show these shortcuts" },
];

const SEQUENCE_TIMEOUT_MS = 1_000;

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

/**
 * Matches keystrokes against sequences. Pure, so it is tested without a DOM:
 * feed it keys with their timestamps and it returns the completed sequence.
 */
export function createSequenceMatcher(sequences: readonly string[]) {
  let pending: { keys: string[]; at: number } | null = null;
  const parsed = sequences.map((sequence) => sequence.split(" "));

  return (key: string, at: number): string | null => {
    const prefix =
      pending !== null && at - pending.at <= SEQUENCE_TIMEOUT_MS ? [...pending.keys, key] : [key];
    for (const candidate of [prefix, [key]]) {
      const exact = parsed.find(
        (keys) => keys.length === candidate.length && keys.every((k, i) => k === candidate[i]),
      );
      if (exact !== undefined) {
        pending = null;
        return exact.join(" ");
      }
      const partial = parsed.some(
        (keys) => keys.length > candidate.length && candidate.every((k, i) => k === keys[i]),
      );
      if (partial) {
        pending = { keys: candidate, at };
        return null;
      }
    }
    pending = null;
    return null;
  };
}

/** Calls `onShortcut` with the matched sequence ("g o", "/", ...). */
export function useShortcuts(onShortcut: (keys: string) => void): void {
  useEffect(() => {
    const match = createSequenceMatcher(SHORTCUTS.map((shortcut) => shortcut.keys));
    const listener = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (isTyping(event.target)) return;
      const matched = match(event.key, event.timeStamp);
      if (matched === null) return;
      event.preventDefault();
      onShortcut(matched);
    };
    document.addEventListener("keydown", listener);
    return () => {
      document.removeEventListener("keydown", listener);
    };
  }, [onShortcut]);
}
