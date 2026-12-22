/**
 * The current time as React state, refreshed on an interval, so elapsed
 * durations ("ongoing for 4m") stay current without reading the clock
 * during render.
 */
import { useEffect, useState } from "react";

export const NOW_TICK_MS = 15_000;

export function useNow(tickMs: number = NOW_TICK_MS): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, tickMs);
    return () => {
      clearInterval(timer);
    };
  }, [tickMs]);
  return now;
}
