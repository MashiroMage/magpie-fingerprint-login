import test from "node:test";
import assert from "node:assert/strict";
import { detectEnvironment } from "../lib/environment.mjs";

test("environment detection returns a safe browser and installer projection", async () => {
  const result = await detectEnvironment({});
  assert.equal(typeof result.platform, "string");
  assert.equal(typeof result.arch, "string");
  assert.equal(typeof result.browser.installed, "boolean");
  assert.ok(result.browser.executable === null || typeof result.browser.executable === "string");
  assert.equal(typeof result.canInstall, "boolean");
  assert.equal(typeof result.installer.available, "boolean");
  assert.equal(typeof result.installer.requiresPrivilege, "boolean");
});
