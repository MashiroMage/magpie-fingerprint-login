import test from "node:test";
import assert from "node:assert/strict";
import { createFingerprint } from "../lib/fingerprint.mjs";

test("every login gets a fresh id and realistic viewport", () => {
  const first = createFingerprint("account");
  const second = createFingerprint("account");
  assert.notEqual(first.id, second.id);
  assert.match(first.id, /^[a-f0-9]{16}$/);
  assert.ok(first.viewport.width >= 1280);
  assert.ok(first.viewport.height >= 768);
  assert.ok(first.locale);
  assert.ok(first.timezone);
});

test("fingerprint aligns locale and timezone with proxy exit region", () => {
  const jp = createFingerprint("seed", { country: "JP", timezone: "Asia/Tokyo" });
  assert.equal(jp.locale, "ja-JP");
  assert.equal(jp.timezone, "Asia/Tokyo");
  assert.equal(jp.country, "JP");
});
