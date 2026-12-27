import { describe, expect, it } from "vitest";
import {
  parseAutoClaim,
  parseEntry,
  parsePendingCount,
  parsePendingRange,
  parseReadGroup,
  ReplyShapeError,
} from "../../src/replies.js";

describe("stream reply parsers", () => {
  it("parses an entry and drops a deleted one", () => {
    expect(parseEntry(["1-0", ["payload", "{}", "extra", "x"]])).toEqual({
      id: "1-0",
      fields: { payload: "{}", extra: "x" },
    });
    expect(parseEntry(["2-0", null])).toBeNull();
  });

  it("parses XREADGROUP, including the BLOCK timeout nil", () => {
    expect(parseReadGroup(null)).toEqual([]);
    expect(
      parseReadGroup([
        [
          "probe-jobs",
          [
            ["1-0", ["payload", "a"]],
            ["1-1", ["payload", "b"]],
          ],
        ],
      ]).map((entry) => entry.id),
    ).toEqual(["1-0", "1-1"]);
  });

  it("parses XAUTOCLAIM's cursor and entries, skipping trimmed ids", () => {
    expect(
      parseAutoClaim([
        "0-0",
        [
          ["5-0", ["payload", "x"]],
          ["6-0", null],
        ],
        ["7-0"],
      ]),
    ).toEqual({
      next: "0-0",
      entries: [{ id: "5-0", fields: { payload: "x" } }],
    });
  });

  it("parses extended and summary XPENDING", () => {
    expect(parsePendingRange([["1-0", "host-1", 95_000, 3]])).toEqual([
      { id: "1-0", consumer: "host-1", idleMs: 95_000, deliveries: 3 },
    ]);
    expect(parsePendingCount([4, "1-0", "9-0", [["host-1", "4"]]])).toBe(4);
    expect(parsePendingCount([0, null, null, null])).toBe(0);
  });

  it.each([
    ["a non-array entry", () => parseEntry("nope")],
    ["odd field lists", () => parseEntry(["1-0", ["payload"]])],
    ["a numeric field value", () => parseEntry(["1-0", ["payload", 7]])],
    ["a non-integer delivery count", () => parsePendingRange([["1-0", "c", 1, "x"]])],
    ["a count with trailing text", () => parsePendingRange([["1-0", "c", "95ms", 1]])],
  ])("rejects %s", (_label, parse) => {
    expect(parse).toThrow(ReplyShapeError);
  });
});
