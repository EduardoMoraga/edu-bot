import { expect, it } from "vitest";

import { BadRecoveryPhrase, parseRecoveryPhrase, recoveryPhrase } from "./phrase.ts";
import { newSyncKey, syncKey } from "./seal.ts";

it("reads a recovery phrase back as the same key, however it is typed", () => {
  for (const key of [newSyncKey(), newSyncKey(), syncKey(new Uint8Array(32)), syncKey(new Uint8Array(32).fill(255))]) {
    const phrase = recoveryPhrase(key);
    expect(phrase).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){13}$/u);
    expect(parseRecoveryPhrase(phrase).equals(key)).toBe(true);
    const typed = ` ${phrase.toLowerCase().replaceAll("-", " ").replaceAll("1", "l").replaceAll("0", "o")} `;
    expect(parseRecoveryPhrase(typed).equals(key)).toBe(true);
  }
});

it("catches a typo, a missing group and a letter that is not in the alphabet", () => {
  const phrase = recoveryPhrase(newSyncKey());
  for (let at = 0; at < phrase.length; at++) {
    if (phrase[at] === "-") continue;
    const typo = phrase.slice(0, at) + (phrase[at] === "7" ? "8" : "7") + phrase.slice(at + 1);
    expect(() => parseRecoveryPhrase(typo), `a typo at ${at}`).toThrow(BadRecoveryPhrase);
  }
  expect(() => parseRecoveryPhrase(phrase.slice(5))).toThrow(BadRecoveryPhrase);
  expect(() => parseRecoveryPhrase(`U${phrase.slice(1)}`)).toThrow(BadRecoveryPhrase);
});
