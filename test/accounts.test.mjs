import test from "node:test";
import assert from "node:assert/strict";
import { projectAccounts } from "../lib/accounts.mjs";

test("account projection keeps only non-secret selection fields", () => {
  const result = projectAccounts([
    { agent: "codex", user: "one@example.com", alias: "One", active: true, accessToken: "secret" },
    { agent: "codex", user: "one@example.com", alias: "duplicate" },
    { agent: "claude", user: "two@example.com", on: false },
    { agent: "plugin:qoder", user: "three@example.com", active: false },
    { agent: "", user: "missing@example.com" },
  ]);
  assert.deepEqual(result, [
    { id: "codex:one@example.com", provider: "codex", user: "one@example.com", alias: "One", label: "One", active: true, on: true },
    { id: "claude:two@example.com", provider: "claude", user: "two@example.com", alias: "", label: "two@example.com", active: false, on: false },
    { id: "qoder:three@example.com", provider: "qoder", user: "three@example.com", alias: "", label: "three@example.com", active: false, on: true },
  ]);
  assert.equal(JSON.stringify(result).includes("secret"), false);
});
