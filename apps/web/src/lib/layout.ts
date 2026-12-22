/** Cards or a compact list on the overview, remembered on this device. */
import { useCallback, useState } from "react";

export type OverviewLayout = "cards" | "list";

const STORAGE_KEY = "sentinel.overview";

function savedLayout(): OverviewLayout {
  try {
    return localStorage.getItem(STORAGE_KEY) === "list" ? "list" : "cards";
  } catch {
    return "cards";
  }
}

export function useOverviewLayout(): [OverviewLayout, (layout: OverviewLayout) => void] {
  const [layout, setLayout] = useState<OverviewLayout>(savedLayout);
  const choose = useCallback((next: OverviewLayout) => {
    setLayout(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Storage disabled: the choice lasts for this page only.
    }
  }, []);
  return [layout, choose];
}
