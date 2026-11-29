import { createHash } from "node:crypto";

import { syncKey, type SyncKey } from "./seal.ts";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const GROUP = 4;
const KEY_CHARS = 52;
const CHECK_CHARS = 4;
const READS_AS: Record<string, string> = { I: "1", L: "1", O: "0" };

export class BadRecoveryPhrase extends Error {
  readonly code: "phrase-length" | "phrase-typo";
  constructor(code: BadRecoveryPhrase["code"], message: string) {
    super(message);
    this.code = code;
  }
}

function toBase32(bytes: Uint8Array, chars: number): string {
  let bits = 0n;
  for (const byte of bytes) bits = (bits << 8n) | BigInt(byte);
  bits <<= BigInt(chars * 5 - bytes.length * 8);
  let out = "";
  for (let i = chars - 1; i >= 0; i--) out += ALPHABET[Number((bits >> BigInt(i * 5)) & 31n)];
  return out;
}

const checksum = (key: Uint8Array) => toBase32(createHash("sha256").update(key).digest().subarray(0, 3), 5).slice(0, CHECK_CHARS);

/** The sync key as 13 groups of four Crockford base32 characters, then one checksum group. */
export function recoveryPhrase(key: SyncKey): string {
  const text = toBase32(key, KEY_CHARS) + checksum(key);
  return text.match(new RegExp(`.{${GROUP}}`, "gu"))!.join("-");
}

/** Spaces, dashes and case do not matter, and I, L and O read as 1, 1 and 0. */
export function parseRecoveryPhrase(phrase: string): SyncKey {
  const text = phrase.toUpperCase().replace(/[\s-]/gu, "").replace(/[ILO]/gu, (letter) => READS_AS[letter]!);
  if (text.length !== KEY_CHARS + CHECK_CHARS) throw new BadRecoveryPhrase("phrase-length", `A recovery phrase has ${KEY_CHARS + CHECK_CHARS} letters and digits.`);
  let bits = 0n;
  for (const char of text.slice(0, KEY_CHARS)) {
    const value = ALPHABET.indexOf(char);
    if (value < 0) throw new BadRecoveryPhrase("phrase-typo", `"${char}" is not in a recovery phrase.`);
    bits = (bits << 5n) | BigInt(value);
  }
  const spare = BigInt(KEY_CHARS * 5 - 256);
  if (bits & ((1n << spare) - 1n)) throw new BadRecoveryPhrase("phrase-typo", "This recovery phrase has a typo.");
  bits >>= spare;
  const bytes = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) { bytes[i] = Number(bits & 255n); bits >>= 8n; }
  if (checksum(bytes) !== text.slice(KEY_CHARS)) throw new BadRecoveryPhrase("phrase-typo", "This recovery phrase has a typo.");
  return syncKey(bytes);
}
