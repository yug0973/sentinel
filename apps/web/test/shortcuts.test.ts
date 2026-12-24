import { fireEvent, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useShortcuts } from "../src/lib/shortcuts.js";

afterEach(() => {
  document.body.replaceChildren();
});

function listen() {
  const onShortcut = vi.fn<(keys: string) => void>();
  return {
    onShortcut,
    ...renderHook(() => {
      useShortcuts(onShortcut);
    }),
  };
}

describe("useShortcuts", () => {
  it("reports single keys and two-key sequences", () => {
    const { onShortcut } = listen();
    fireEvent.keyDown(document.body, { key: "/" });
    fireEvent.keyDown(document.body, { key: "g" });
    fireEvent.keyDown(document.body, { key: "i" });
    expect(onShortcut.mock.calls).toEqual([["/"], ["g i"]]);
  });

  it.each(["input", "textarea", "select"])("ignores keys typed into a %s", (tag) => {
    const { onShortcut } = listen();
    const field = document.body.appendChild(document.createElement(tag));
    fireEvent.keyDown(field, { key: "n" });
    expect(onShortcut).not.toHaveBeenCalled();
  });

  it.each(["ctrlKey", "metaKey", "altKey"])("leaves %s combinations to the browser", (modifier) => {
    const { onShortcut } = listen();
    fireEvent.keyDown(document.body, { key: "n", [modifier]: true });
    expect(onShortcut).not.toHaveBeenCalled();
  });

  it("stops the browser acting on a matched key only", () => {
    listen();
    // fireEvent returns false when the default action was prevented.
    expect(fireEvent.keyDown(document.body, { key: "/" })).toBe(false);
    expect(fireEvent.keyDown(document.body, { key: "x" })).toBe(true);
  });

  it("stops listening once the screen is gone", () => {
    const { onShortcut, unmount } = listen();
    unmount();
    fireEvent.keyDown(document.body, { key: "n" });
    expect(onShortcut).not.toHaveBeenCalled();
  });
});
