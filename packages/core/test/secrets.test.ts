import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSecretBox, SECRET_IV_BYTES, SECRET_TAG_BYTES } from "../src/index.js";

const key = randomBytes(32);
const context = "notification_channel:2b1f0c5e-0d4b-4a8e-9a43-8f9c6f0d7e21";
const plaintext = JSON.stringify({ botToken: "123456:secret", chatId: "-1001" });

describe("secret box (§11.2)", () => {
  it("round-trips with a fresh IV every time", () => {
    const box = createSecretBox(key);
    const first = box.seal(plaintext, context);
    const second = box.seal(plaintext, context);

    expect(first.iv).toHaveLength(SECRET_IV_BYTES);
    expect(first.tag).toHaveLength(SECRET_TAG_BYTES);
    expect(first.iv.equals(second.iv)).toBe(false);
    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
    expect(first.ciphertext.toString("utf8")).not.toContain("secret");
    expect(box.open(first, context)).toEqual({ ok: true, value: plaintext });
  });

  it("refuses another row's context, a different key and tampered data", () => {
    const sealed = createSecretBox(key).seal(plaintext, context);
    const failed = { ok: false, error: { kind: "authentication_failed" } };
    const tampered = Buffer.from(sealed.ciphertext);
    tampered.writeUInt8(tampered.readUInt8(0) ^ 1, 0);

    expect(createSecretBox(key).open(sealed, "notification_channel:other")).toEqual(failed);
    expect(createSecretBox(randomBytes(32)).open(sealed, context)).toEqual(failed);
    expect(createSecretBox(key).open({ ...sealed, ciphertext: tampered }, context)).toEqual(failed);
  });

  it("reports malformed IVs and tags without trying to decrypt", () => {
    const box = createSecretBox(key);
    const sealed = box.seal(plaintext, context);
    const malformed = { ok: false, error: { kind: "malformed" } };
    expect(box.open({ ...sealed, iv: sealed.iv.subarray(0, 8) }, context)).toEqual(malformed);
    expect(box.open({ ...sealed, tag: sealed.tag.subarray(0, 4) }, context)).toEqual(malformed);
  });

  it("keeps its own copy of the key", () => {
    const mutable = Buffer.from(key);
    const box = createSecretBox(mutable);
    const sealed = box.seal(plaintext, context);
    mutable.fill(0);
    expect(box.open(sealed, context)).toEqual({ ok: true, value: plaintext });
  });

  it("rejects a key of the wrong length", () => {
    expect(() => createSecretBox(randomBytes(16))).toThrow("32 bytes");
  });
});
