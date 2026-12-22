import { describe, expect, it } from "vitest";
import {
  UnwrapError,
  andThen,
  err,
  fromPromise,
  isErr,
  isOk,
  map,
  mapErr,
  ok,
  unwrap,
  unwrapOr,
  type Result,
} from "../src/index.js";

const good = ok(2) as Result<number, string>;
const bad = err("boom") as Result<number, string>;

describe("Result", () => {
  it("constructs Ok and Err with a boolean discriminant", () => {
    expect(good).toEqual({ ok: true, value: 2 });
    expect(bad).toEqual({ ok: false, error: "boom" });
  });

  it("narrows with isOk / isErr", () => {
    expect(isOk(good)).toBe(true);
    expect(isErr(good)).toBe(false);
    expect(isOk(bad)).toBe(false);
    expect(isErr(bad)).toBe(true);
  });

  it("map transforms only Ok", () => {
    expect(map(good, (n) => n * 10)).toEqual(ok(20));
    expect(map(bad, (n) => n * 10)).toBe(bad);
  });

  it("mapErr transforms only Err", () => {
    expect(mapErr(bad, (e) => e.toUpperCase())).toEqual(err("BOOM"));
    expect(mapErr(good, (e) => e.toUpperCase())).toBe(good);
  });

  it("andThen chains fallible steps and short-circuits on Err", () => {
    const half = (n: number): Result<number, "odd"> => (n % 2 === 0 ? ok(n / 2) : err("odd"));
    expect(andThen(ok(8), half)).toEqual(ok(4));
    expect(andThen(ok(3), half)).toEqual(err("odd"));
    expect(andThen(bad, half)).toBe(bad);
  });

  it("unwrapOr returns the fallback for Err", () => {
    expect(unwrapOr(good, 0)).toBe(2);
    expect(unwrapOr(bad, 0)).toBe(0);
  });

  it("unwrap returns the value or throws UnwrapError carrying the error", () => {
    expect(unwrap(good)).toBe(2);
    expect(() => unwrap(bad)).toThrow(UnwrapError);
    expect(() => unwrap(bad)).toThrow("Called unwrap on an Err: boom");
    expect(() => unwrap(err(new Error("inner")))).toThrow("inner");
    expect(() => unwrap(err({ code: 42 }))).toThrow('{"code":42}');

    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    expect(() => unwrap(err(circular))).toThrow("[object Object]");

    try {
      unwrap(bad);
    } catch (error) {
      expect((error as UnwrapError).error).toBe("boom");
    }
  });

  it("fromPromise captures resolution and rejection", async () => {
    expect(await fromPromise(() => Promise.resolve(1), String)).toEqual(ok(1));
    expect(
      await fromPromise(
        () => Promise.reject(new Error("nope")),
        (cause) => (cause instanceof Error ? cause.message : "unknown"),
      ),
    ).toEqual(err("nope"));
  });
});
