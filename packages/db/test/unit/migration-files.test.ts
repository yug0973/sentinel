import { describe, expect, it } from "vitest";
import {
  MigrationError,
  checksum,
  orderMigrationNames,
  readMigrations,
} from "../../src/migrate.js";
import { isUniqueViolation } from "../../src/repositories/errors.js";

describe("orderMigrationNames", () => {
  it("sorts lexically and ignores non-SQL files", () => {
    expect(
      orderMigrationNames(["0002_add_x.sql", "README.md", "0001_initial_schema.sql", ".gitkeep"]),
    ).toEqual(["0001_initial_schema.sql", "0002_add_x.sql"]);
  });

  it.each(["1_initial.sql", "0001-initial.sql", "0001_Initial.sql", "0001_.sql", "init.sql"])(
    "rejects the malformed name %s",
    (name) => {
      expect(() => orderMigrationNames([name])).toThrow(MigrationError);
    },
  );

  it("rejects two files sharing a number", () => {
    expect(() => orderMigrationNames(["0002_a.sql", "0002_b.sql"])).toThrow(
      /Duplicate migration number 0002/,
    );
  });
});

describe("checksum", () => {
  it("is a stable sha256 hex digest", () => {
    expect(checksum("SELECT 1;\n")).toMatch(/^[0-9a-f]{64}$/);
    expect(checksum("SELECT 1;\n")).toBe(checksum("SELECT 1;\n"));
  });

  it("treats CRLF and LF checkouts as identical", () => {
    expect(checksum("A;\r\nB;\r\n")).toBe(checksum("A;\nB;\n"));
  });

  it("changes when the content changes", () => {
    expect(checksum("SELECT 1;")).not.toBe(checksum("SELECT 2;"));
  });
});

describe("readMigrations", () => {
  it("loads the committed migrations in order with checksums", async () => {
    const files = await readMigrations();
    expect(files.length).toBeGreaterThanOrEqual(1);
    expect(files[0]?.name).toBe("0001_initial_schema.sql");
    expect(files[0]?.sql).toContain("PARTITION BY RANGE (scheduled_for)");
    expect(files[0]?.checksum).toBe(checksum(files[0]?.sql ?? ""));
  });
});

describe("isUniqueViolation", () => {
  const pgError = { code: "23505", constraint: "projects_user_slug_key" };

  it("matches a driver error and a wrapped one", () => {
    expect(isUniqueViolation(pgError)).toBe(true);
    expect(isUniqueViolation({ message: "wrapped", cause: pgError })).toBe(true);
  });

  it("filters by constraint name when given", () => {
    expect(isUniqueViolation(pgError, "projects_user_slug_key")).toBe(true);
    expect(isUniqueViolation(pgError, "users_email_key")).toBe(false);
  });

  it("rejects other errors and non-objects", () => {
    expect(isUniqueViolation({ code: "23503" })).toBe(false);
    expect(isUniqueViolation(new Error("x"))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation("23505")).toBe(false);
  });
});
