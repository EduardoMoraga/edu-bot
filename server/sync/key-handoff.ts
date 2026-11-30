import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID, type KeyObject } from "node:crypto";

import type { AccountSyncKeyAsk, AccountSyncProvider, KeyHandoffCollected, KeyHandoffRequest, SealedSyncKey } from "../../shared/account-sync.ts";

export const HANDOFF_TTL_MS = 5 * 60_000;
const MAX_ASKS = 4;
const INFO = "edu-bot account-sync key handoff v1";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const raw = (key: KeyObject) => Buffer.from(key.export({ format: "jwk" }).x!, "base64url");
const publicX25519 = (encoded: string) => createPublicKey({ key: { kty: "OKP", crv: "X25519", x: encoded }, format: "jwk" });

export class BadHandoff extends Error {}

/** `context` (the ask's id) binds the sealed key to that one ask: it is in the HKDF info and the GCM additional data. */
function boxKey(secret: Buffer, salt: Buffer, asker: Buffer, giver: Buffer, context: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, salt, Buffer.concat([Buffer.from(`${INFO}\0${context}\0`), asker, giver]), 32));
}

/** The asker's side: a fresh X25519 pair that lives only in memory for one ask. */
export function handoffKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const own = raw(publicKey);
  return {
    publicKey: b64(own),
    open(sealed: SealedSyncKey, context: string): Buffer {
      try {
        const giver = Buffer.from(sealed.publicKey, "base64url");
        const secret = diffieHellman({ privateKey, publicKey: publicX25519(sealed.publicKey) });
        const box = Buffer.from(sealed.box, "base64url");
        const decipher = createDecipheriv("aes-256-gcm", boxKey(secret, Buffer.from(sealed.salt, "base64url"), own, giver, context), Buffer.from(sealed.nonce, "base64url"));
        decipher.setAAD(Buffer.from(context));
        decipher.setAuthTag(box.subarray(box.length - 16));
        const key = Buffer.concat([decipher.update(box.subarray(0, box.length - 16)), decipher.final()]);
        if (key.length !== 32) throw new BadHandoff("The key that came back is not a sync key.");
        return key;
      } catch (error) {
        if (error instanceof BadHandoff) throw error;
        throw new BadHandoff("The key that came back cannot be opened.");
      }
    },
  };
}

/** The giver's side, with a fresh X25519 pair of its own. */
export function sealForAsker(key: Buffer, askerPublicKey: string, context: string): SealedSyncKey {
  const asker = Buffer.from(askerPublicKey, "base64url");
  const own = generateKeyPairSync("x25519");
  const giver = raw(own.publicKey);
  const secret = diffieHellman({ privateKey: own.privateKey, publicKey: publicX25519(askerPublicKey) });
  const salt = randomBytes(16), nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", boxKey(secret, salt, asker, giver, context), nonce);
  cipher.setAAD(Buffer.from(context));
  const box = Buffer.concat([cipher.update(key), cipher.final(), cipher.getAuthTag()]);
  return { publicKey: b64(giver), salt: b64(salt), nonce: b64(nonce), box: b64(box) };
}

export function readAskerKey(encoded: string): string | null {
  try {
    if (!/^[\w-]{43}$/u.test(encoded) || Buffer.from(encoded, "base64url").length !== 32) return null;
    publicX25519(encoded);
    return encoded;
  } catch {
    return null;
  }
}

interface Ask { id: string; node: string; name: string; publicKey: string; expiresAt: number; answer: "denied" | SealedSyncKey | null }

export type GiverRefusal = "handoff-no-key" | "handoff-other-account" | "handoff-busy";

/** The computer that holds the key: asks wait for the person's answer here, and each expires after five minutes. An ask
 * is collected once, by the Tailscale node that made it. */
export function keyGiver(deps: { held: () => { key: Buffer; provider: AccountSyncProvider; accountId: string } | null; now?: () => number; log?: (line: string) => void }) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const asks = new Map<string, Ask>();
  const sweep = () => { for (const [id, ask] of asks) if (now() >= ask.expiresAt) asks.delete(id); };

  return {
    ask(node: string, request: KeyHandoffRequest): { ok: true; id: string; expiresAt: number } | { ok: false; code: GiverRefusal } {
      sweep();
      const held = deps.held();
      if (!held) return { ok: false, code: "handoff-no-key" };
      if (held.provider !== request.provider || held.accountId !== request.accountId) return { ok: false, code: "handoff-other-account" };
      for (const [id, ask] of asks) if (ask.node === node) asks.delete(id);
      if (asks.size >= MAX_ASKS) return { ok: false, code: "handoff-busy" };
      const ask: Ask = { id: randomUUID(), node, name: request.name, publicKey: request.publicKey, expiresAt: now() + HANDOFF_TTL_MS, answer: null };
      asks.set(ask.id, ask);
      log(`account sync: ${request.name} asks for the sync key`);
      return { ok: true, id: ask.id, expiresAt: ask.expiresAt };
    },

    collect(node: string, id: string): KeyHandoffCollected {
      sweep();
      const ask = asks.get(id);
      if (!ask || ask.node !== node) return { state: "expired" };
      if (ask.answer === null) return { state: "waiting" };
      asks.delete(id);
      return ask.answer === "denied" ? { state: "denied" } : { state: "given", sealed: ask.answer };
    },

    pending(): AccountSyncKeyAsk[] {
      sweep();
      return [...asks.values()].filter((ask) => ask.answer === null).map(({ id, name, expiresAt }) => ({ id, name, expiresAt }));
    },

    /** False when that ask is gone, answered, or this computer no longer holds the key. */
    answer(id: string, give: boolean): boolean {
      sweep();
      const ask = asks.get(id);
      const held = give ? deps.held() : null;
      if (!ask || ask.answer !== null || (give && !held)) return false;
      ask.answer = give ? sealForAsker(held!.key, ask.publicKey, ask.id) : "denied";
      log(`account sync: the sync key was ${give ? "given to" : "refused to"} ${ask.name}`);
      return true;
    },
  };
}

export type KeyGiver = ReturnType<typeof keyGiver>;
