import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";

export type SyncKey = Buffer & { readonly __syncKey: unique symbol };

const MAGIC = Buffer.from("EBS1");
const NONCE = 12;
const TAG = 16;
const KEYCHECK_TEXT = Buffer.from("edu-bot account sync keycheck 1");

export class SealError extends Error {}

export function syncKey(bytes: Uint8Array): SyncKey {
  if (bytes.byteLength !== 32) throw new SealError("A sync key is 32 bytes.");
  return Buffer.from(bytes) as SyncKey;
}

export const newSyncKey = (): SyncKey => syncKey(randomBytes(32));

/** AES-256-GCM with a random nonce. The file's path is the additional data, so a file moved to another path fails to open. */
export function seal(key: SyncKey, path: string, plain: Uint8Array): Uint8Array {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(path, "utf8"));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, nonce, body, cipher.getAuthTag()]);
}

export function open(key: SyncKey, path: string, sealed: Uint8Array): Buffer {
  const bytes = Buffer.from(sealed);
  if (bytes.length < MAGIC.length + NONCE + TAG || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new SealError(`${path} is not a sealed sync file.`);
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(MAGIC.length, MAGIC.length + NONCE));
  decipher.setAAD(Buffer.from(path, "utf8"));
  decipher.setAuthTag(bytes.subarray(bytes.length - TAG));
  try {
    return Buffer.concat([decipher.update(bytes.subarray(MAGIC.length + NONCE, bytes.length - TAG)), decipher.final()]);
  } catch {
    throw new SealError(`${path} does not open with this key, or it was changed or moved.`);
  }
}

export const sealKeycheck = (key: SyncKey, path: string) => seal(key, path, KEYCHECK_TEXT);

export function keyFits(key: SyncKey, path: string, sealed: Uint8Array): boolean {
  try {
    const plain = open(key, path, sealed);
    return plain.length === KEYCHECK_TEXT.length && timingSafeEqual(plain, KEYCHECK_TEXT);
  } catch (error) {
    if (error instanceof SealError) return false;
    throw error;
  }
}
