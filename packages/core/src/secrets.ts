/**
 * Secrets at rest (§11.2): AES-256-GCM with a 32-byte key, a fresh random
 * 12-byte IV per seal and the 16-byte auth tag stored alongside.
 *
 * Every sealed value is bound to a context string (for a channel config, its
 * row id) as additional authenticated data, so a ciphertext copied into
 * another row fails to open instead of decrypting as that row's secret.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { err, ok, type Result } from "./result.js";

export const SECRET_KEY_BYTES = 32;
export const SECRET_IV_BYTES = 12;
export const SECRET_TAG_BYTES = 16;
const ALGORITHM = "aes-256-gcm";

export interface SealedSecret {
  readonly ciphertext: Buffer;
  readonly iv: Buffer;
  readonly tag: Buffer;
}

export interface SecretError {
  /** Never includes key material or plaintext. */
  readonly kind: "malformed" | "authentication_failed";
}

export interface SecretBox {
  seal(plaintext: string, context: string): SealedSecret;
  open(sealed: SealedSecret, context: string): Result<string, SecretError>;
}

export function createSecretBox(key: Buffer): SecretBox {
  if (key.length !== SECRET_KEY_BYTES) {
    throw new RangeError(`encryption key must be ${SECRET_KEY_BYTES} bytes, got ${key.length}`);
  }
  // A private copy: the caller's buffer may be reused or zeroed.
  const secretKey = Buffer.from(key);

  return {
    seal(plaintext, context) {
      const iv = randomBytes(SECRET_IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, secretKey, iv, { authTagLength: SECRET_TAG_BYTES });
      cipher.setAAD(Buffer.from(context, "utf8"));
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return { ciphertext, iv, tag: cipher.getAuthTag() };
    },

    open(sealed, context) {
      if (sealed.iv.length !== SECRET_IV_BYTES || sealed.tag.length !== SECRET_TAG_BYTES) {
        return err({ kind: "malformed" });
      }
      const decipher = createDecipheriv(ALGORITHM, secretKey, sealed.iv, {
        authTagLength: SECRET_TAG_BYTES,
      });
      decipher.setAAD(Buffer.from(context, "utf8"));
      decipher.setAuthTag(sealed.tag);
      try {
        const plaintext = Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]);
        return ok(plaintext.toString("utf8"));
      } catch {
        // Wrong key, wrong context or tampered data: GCM cannot tell them apart.
        return err({ kind: "authentication_failed" });
      }
    },
  };
}
