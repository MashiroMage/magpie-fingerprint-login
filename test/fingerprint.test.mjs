import test from "node:test";
import assert from "node:assert/strict";
import { createFingerprint } from "../lib/fingerprint.mjs";

test("every login gets a fresh id, 1920x1080 screen, and realistic viewport", () => {
  const first = createFingerprint();
  const second = createFingerprint();
  assert.notEqual(first.id, second.id);
  assert.deepEqual(first.screen, { width: 1920, height: 1080 });
  assert.ok(first.viewport.width >= 1280 && first.viewport.width <= first.screen.width);
  assert.ok(first.viewport.height >= 720 && first.viewport.height <= first.screen.height);
  assert.ok(first.windowPosition.x >= 0 && first.windowPosition.x + first.viewport.width <= first.screen.width);
  assert.ok(first.windowPosition.y >= 0 && first.windowPosition.y + first.viewport.height <= first.screen.height);
  assert.match(first.locale, /^[a-z]{2}-[A-Z]{2}$/);
  assert.ok(first.timezone.includes("/"));
});

test("fingerprint aligns locale and timezone with proxy exit region", () => {
  const jp = createFingerprint("seed", { country: "JP", timezone: "Asia/Tokyo" });
  assert.equal(jp.locale, "ja-JP");
  assert.equal(jp.timezone, "Asia/Tokyo");
  const de = createFingerprint("seed", { country: "DE", timezone: "Europe/Berlin" });
  assert.equal(de.locale, "de-DE");
  assert.equal(de.timezone, "Europe/Berlin");
});
