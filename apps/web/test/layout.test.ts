import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useOverviewLayout } from "../src/lib/layout.js";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useOverviewLayout", () => {
  it("starts with cards", () => {
    const { result } = renderHook(() => useOverviewLayout());
    expect(result.current[0]).toBe("cards");
  });

  it("remembers the choice for the next visit", () => {
    const first = renderHook(() => useOverviewLayout());
    act(() => {
      first.result.current[1]("list");
    });
    expect(first.result.current[0]).toBe("list");
    first.unmount();

    const second = renderHook(() => useOverviewLayout());
    expect(second.result.current[0]).toBe("list");
  });

  it("falls back to cards when the saved value is not a layout", () => {
    localStorage.setItem("sentinel.overview", "grid");
    const { result } = renderHook(() => useOverviewLayout());
    expect(result.current[0]).toBe("cards");
  });

  it("still switches when storage is blocked", () => {
    const blocked = () => {
      throw new DOMException("Storage is disabled", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);

    const { result } = renderHook(() => useOverviewLayout());
    expect(result.current[0]).toBe("cards");
    act(() => {
      result.current[1]("list");
    });
    expect(result.current[0]).toBe("list");
  });
});
