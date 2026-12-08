import assert from "node:assert/strict";
import test from "node:test";

import {
  MIN_PASSWORD,
  PASSWORD_LOCKOUT_SECONDS,
  PRODUCTION_SCRYPT,
  RECOVERY_LOCKOUT_SECONDS,
  createVault,
  createFilmKey,
  decryptBytes,
  encryptBytes,
  generatePhrase,
  lockoutDelay,
  limitedKeyForFullSession,
  openFilmKey,
  parsePhrase,
  phraseQuizIndexes,
  recover,
  setLimitedCode,
  shareFilmKey,
  unlock,
} from "../web/src/vault.mjs";

const FAST = { N: 1024, r: 8, p: 1, dkLen: 32 };

test("lockout waits get longer every time", () => {
  assert.deepEqual(
    PASSWORD_LOCKOUT_SECONDS.map((_, i) => lockoutDelay(PASSWORD_LOCKOUT_SECONDS, i + 1)),
    [...PASSWORD_LOCKOUT_SECONDS],
  );
  for (let i = 1; i < PASSWORD_LOCKOUT_SECONDS.length; i++) {
    assert.ok(PASSWORD_LOCKOUT_SECONDS[i] > PASSWORD_LOCKOUT_SECONDS[i - 1]);
    assert.ok(lockoutDelay(PASSWORD_LOCKOUT_SECONDS, i + 1) >= lockoutDelay(PASSWORD_LOCKOUT_SECONDS, i));
  }
  assert.equal(lockoutDelay(PASSWORD_LOCKOUT_SECONDS, 0), 0);
  assert.equal(lockoutDelay(PASSWORD_LOCKOUT_SECONDS, 99), PASSWORD_LOCKOUT_SECONDS.at(-1));
  for (let i = 1; i < RECOVERY_LOCKOUT_SECONDS.length; i++) {
    assert.ok(RECOVERY_LOCKOUT_SECONDS[i] > RECOVERY_LOCKOUT_SECONDS[i - 1]);
  }
  assert.ok(PRODUCTION_SCRYPT.N >= 2 ** 15);
  assert.ok(MIN_PASSWORD >= 8);
});

test("recovery phrase round-trips and a quiz picks three words", () => {
  for (let i = 0; i < 20; i++) {
    const words = generatePhrase();
    const parsed = parsePhrase(words.join("  ").toUpperCase());
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.words, words);
  }
  let cursor = 0;
  const indexes = phraseQuizIndexes(12, 3, () => {
    cursor += 0.37;
    return cursor % 1;
  });
  assert.equal(new Set(indexes).size, 3);
  assert.deepEqual(indexes, [...indexes].sort((a, b) => a - b));
  assert.equal(parsePhrase("not a real phrase at all here now yes").ok, false);
});

test("password hash, wrong guess, lockout, and recovery keep the film", async () => {
  const phrase = generatePhrase();
  const created = await createVault("correct-horse", phrase, FAST);
  const secret = new TextEncoder().encode("private film");
  const sealed = await encryptBytes(created.vaultKey, secret);
  const opened = await unlock(created.record, "correct-horse", 0);
  assert.equal(new TextDecoder().decode(await decryptBytes(opened.vaultKey, sealed)), "private film");
  assert.equal(opened.record.passwordFailures, 0);

  let record = created.record;
  try {
    await unlock(record, "wrong-password", 1_000);
    assert.fail("wrong password should throw");
  } catch (err) {
    assert.equal(err.code, "auth");
    assert.equal(err.waitSeconds, PASSWORD_LOCKOUT_SECONDS[0]);
    assert.equal(err.record.passwordFailures, 1);
    assert.equal(err.record.passwordLockedUntil, 1_000 + PASSWORD_LOCKOUT_SECONDS[0] * 1000);
    record = err.record;
  }
  await assert.rejects(
    () => unlock(record, "correct-horse", 1_500),
    (err) => {
      assert.equal(err.code, "locked");
      assert.equal(err.record.passwordFailures, 1);
      return true;
    },
  );
  try {
    await unlock(record, "still-wrong", record.passwordLockedUntil);
    assert.fail("second wrong password should throw");
  } catch (err) {
    assert.equal(err.record.passwordFailures, 2);
    assert.equal(err.waitSeconds, PASSWORD_LOCKOUT_SECONDS[1]);
    assert.ok(PASSWORD_LOCKOUT_SECONDS[1] > PASSWORD_LOCKOUT_SECONDS[0]);
    record = err.record;
  }

  const recovered = await recover(record, phrase.join(" "), "brand-new-password", record.passwordLockedUntil + 10);
  assert.equal(recovered.record.passwordFailures, 0);
  assert.equal(recovered.record.passwordLockedUntil, 0);
  const again = await unlock(recovered.record, "brand-new-password", record.passwordLockedUntil + 10);
  assert.equal(new TextDecoder().decode(await decryptBytes(again.vaultKey, sealed)), "private film");
  await assert.rejects(() => unlock(recovered.record, "correct-horse", record.passwordLockedUntil + 10));
});

test("recovery guesses escalate on their own and a bad file does not open", async () => {
  const phrase = generatePhrase();
  const created = await createVault("correct-horse", phrase, FAST);
  const sealed = await encryptBytes(created.vaultKey, new Uint8Array([1, 2, 3, 4]));
  let record = created.record;
  try {
    await recover(record, "one two three four five six seven eight nine ten eleven twelve", "another-password", 5_000);
    assert.fail("bad phrase should throw");
  } catch (err) {
    assert.equal(err.code, "auth");
    assert.equal(err.record.recoveryFailures, 1);
    assert.equal(err.record.passwordFailures, 0);
    assert.equal(err.waitSeconds, RECOVERY_LOCKOUT_SECONDS[0]);
    record = err.record;
  }
  await assert.rejects(() => recover(record, phrase.join(" "), "another-password", 5_100), (err) => err.code === "locked");
  const tampered = { iv: sealed.iv, ct: new Uint8Array(sealed.ct) };
  tampered.ct[0] ^= 0xff;
  await assert.rejects(() => decryptBytes(created.vaultKey, tampered));
});

test("short passwords are refused", async () => {
  await assert.rejects(() => createVault("short", generatePhrase(), FAST), (err) => err.code === "weak");
});

test("a second password opens a different library and a wrong password still locks out", async () => {
  const phrase = generatePhrase();
  const created = await createVault("correct-horse", phrase, FAST, "ordinary-films");
  const stored = JSON.stringify(created.record);
  assert.equal(stored.includes("decoy"), false);
  assert.equal(stored.includes("correct-horse"), false);
  assert.equal(stored.includes("ordinary-films"), false);
  const real = await unlock(created.record, "correct-horse", 0);
  const other = await unlock(created.record, "ordinary-films", 0);
  assert.notEqual(real.slotId, other.slotId);
  const sealed = await encryptBytes(real.vaultKey, new TextEncoder().encode("secret film"));
  await assert.rejects(() => decryptBytes(other.vaultKey, sealed));
  await assert.rejects(() => unlock(created.record, "wrong-password", 0), (err) => err.code === "auth" && err.waitSeconds === PASSWORD_LOCKOUT_SECONDS[0]);
  const recovered = await recover(created.record, phrase.join(" "), "brand-new-password", 0);
  const again = await unlock(recovered.record, "brand-new-password", 0);
  assert.equal(again.slotId, real.slotId);
  const stillOther = await unlock(recovered.record, "ordinary-films", 0);
  assert.equal(stillOther.slotId, other.slotId);
});

test("limited code opens only explicitly shared film keys and survives recovery", async () => {
  const phrase = generatePhrase();
  const created = await createVault("full-password", phrase, FAST, "decoy-password");
  let { record } = await setLimitedCode(created.record, "full-password", "limited-password", 0);
  const limited = await unlock(record, "limited-password", 0);
  assert.equal(limited.limited, true);
  assert.equal(limited.slotId, created.slotId);
  assert.equal(limited.vaultKey, undefined);
  const full = await unlock(record, "full-password", 0);
  const shared = await createFilmKey(full.vaultKey);
  const hidden = await createFilmKey(full.vaultKey);
  let sharedWrap = await shareFilmKey(shared.key, await limitedKeyForFullSession(record, full.slotId, full.vaultKey));
  const sharedBlob = await encryptBytes(shared.key, new TextEncoder().encode("shared"));
  const hiddenBlob = await encryptBytes(hidden.key, new TextEncoder().encode("hidden"));
  const limitedFilmKey = await openFilmKey(limited.limitedKey, sharedWrap);
  assert.equal(new TextDecoder().decode(await decryptBytes(limitedFilmKey, sharedBlob)), "shared");
  await assert.rejects(() => openFilmKey(limited.limitedKey, hidden.fullWrap), (err) => err.code === "decrypt");
  await assert.rejects(() => decryptBytes(limited.limitedKey, hiddenBlob), (err) => err.code === "decrypt");
  await assert.rejects(() => decryptBytes(limitedFilmKey, hiddenBlob), (err) => err.code === "decrypt");
  assert.deepEqual(await openFilmKey(full.vaultKey, hidden.fullWrap), hidden.key);

  await assert.rejects(() => setLimitedCode(record, "full-password", "new-limited-code", 0), (err) => err.code === "error");
  const updated = await setLimitedCode(record, "full-password", "new-limited-code", 0, [sharedWrap]);
  record = updated.record;
  sharedWrap = updated.sharedWraps[0];
  const changed = await unlock(record, "new-limited-code", 0);
  assert.deepEqual(await openFilmKey(changed.limitedKey, sharedWrap), shared.key);
  await assert.rejects(() => openFilmKey(limited.limitedKey, sharedWrap), (err) => err.code === "decrypt");
  await assert.rejects(() => unlock(record, "limited-password", 0), (err) => err.code === "auth");
  const recovered = await recover(record, phrase.join(" "), "new-full-password", 0);
  const afterRecovery = await setLimitedCode(recovered.record, "new-full-password", "another-limited-code", 0, [sharedWrap]);
  record = afterRecovery.record;
  sharedWrap = afterRecovery.sharedWraps[0];
  const again = await unlock(record, "another-limited-code", 0);
  assert.deepEqual(await openFilmKey(again.limitedKey, sharedWrap), shared.key);
  assert.equal((await unlock(record, "decoy-password", 0)).slotId !== created.slotId, true);
});

test("limited credentials cannot collide with full or decoy passwords", async () => {
  const phrase = generatePhrase();
  const created = await createVault("full-password", phrase, FAST, "decoy-password");
  await assert.rejects(() => setLimitedCode(created.record, "full-password", "decoy-password", 0), (err) => err.code === "weak");
  const { record } = await setLimitedCode(created.record, "full-password", "limited-password", 0);
  await assert.rejects(() => setLimitedCode(record, "limited-password", "new-limited-code", 0), (err) => err.code === "auth");
  await assert.rejects(() => recover(record, phrase.join(" "), "limited-password", 0), (err) => err.code === "auth" && err.record.recoveryFailures === 1);
  let locked;
  try {
    await recover(record, phrase.join(" "), "decoy-password", 0);
  } catch (err) {
    assert.equal(err.code, "auth");
    locked = err.record;
  }
  await assert.rejects(() => recover(locked, phrase.join(" "), "new-full-password", 1), (err) => err.code === "locked");
  await assert.rejects(() => unlock(record, "wrong-password", 0), (err) => err.code === "auth" && err.record.passwordFailures === 1);
});
