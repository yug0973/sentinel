import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTheme } from "../src/lib/theme.js";

const root = document.documentElement;

beforeEach(() => {
  localStorage.clear();
  root.classList.add("dark");
});

afterEach(() => {
  vi.restoreAllMocks();
  root.classList.remove("dark");
});

describe("useTheme", () => {
  it("starts with the theme the page was painted in", () => {
    expect(renderHook(() => useTheme()).result.current[0]).toBe("dark");
    root.classList.remove("dark");
    expect(renderHook(() => useTheme()).result.current[0]).toBe("light");
  });

  it("applies light and remembers it", () => {
    const { result } = renderHook(() => useTheme());
    act(() => {
      result.current[1]("light");
    });
    expect(result.current[0]).toBe("light");
    expect(root.classList.contains("dark")).toBe(false);
    expect(localStorage.getItem("sentinel.theme")).toBe("light");
  });

  it("forgets the saved choice when going back to the default", () => {
    const { result } = renderHook(() => useTheme());
    act(() => {
      result.current[1]("light");
    });
    act(() => {
      result.current[1]("dark");
    });
    expect(root.classList.contains("dark")).toBe(true);
    expect(localStorage.getItem("sentinel.theme")).toBeNull();
  });

  it("still switches when storage is blocked", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is disabled", "SecurityError");
    });
    const { result } = renderHook(() => useTheme());
    act(() => {
      result.current[1]("light");
    });
    expect(result.current[0]).toBe("light");
    expect(root.classList.contains("dark")).toBe(false);
  });
});
