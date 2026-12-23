import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindAccountProxy,
  readInstalledPluginProviders,
  readProviderDefaultProxies,
} from "../lib/magpie-config.mjs";

test("bindAccountProxy writes per-account proxy and preserves sibling entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-cfg-"));
  const file = join(dir, "providers.json");
  await writeFile(
    file,
    JSON.stringify({
      providers: [
        { id: "codex", proxy: "direct", accountProxies: { "old@example.com": "http://1.2.3.4:8080" } },
        { id: "plugin:qoder" },
      ],
    }, null, 2),
  );

  const env = { MAGPIE_CONFIG_DIR: dir };
  const bound = await bindAccountProxy({
    env,
    provider: "codex",
    user: "Fresh@Example.com",
    proxy: { type: "socks5", host: "198.51.100.10", port: 1080, username: "alice", password: "pw" },
  });
  assert.equal(bound.synced, true);
  assert.equal(bound.unchanged, false);
  assert.equal(bound.account, "fresh@example.com");

  const again = await bindAccountProxy({
    env,
    provider: "codex",
    user: "fresh@example.com",
    proxy: { type: "socks5", host: "198.51.100.10", port: 1080, username: "alice", password: "pw" },
  });
  assert.equal(again.synced, true);
  assert.equal(again.unchanged, true);

  const direct = await bindAccountProxy({ env, provider: "qoder", user: "u@example.com", proxy: null });
  assert.equal(direct.synced, true);
  assert.equal(direct.proxy, "direct");

  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.providers[0].accountProxies["old@example.com"], "http://1.2.3.4:8080");
  assert.equal(saved.providers[0].accountProxies["fresh@example.com"], "socks5://alice:pw@198.51.100.10:1080");
  assert.equal(saved.providers[1].accountProxies["u@example.com"], "direct");
});

test("bindAccountProxy creates missing provider entry and supports Team account keys", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-cfg-new-"));
  const env = { MAGPIE_CONFIG_DIR: dir };
  const bound = await bindAccountProxy({
    env,
    provider: "codex",
    user: "Alice@Example.com · Team",
    proxy: { type: "socks5", host: "203.0.113.20", port: 1080 },
  });
  assert.equal(bound.synced, true);
  assert.equal(bound.account, "alice@example.com · team");
  const saved = JSON.parse(await readFile(join(dir, "providers.json"), "utf8"));
  assert.equal(saved.providers[0].id, "codex");
  assert.equal(saved.providers[0].accountProxies["alice@example.com · team"], "socks5://203.0.113.20:1080");
});

test("readProviderDefaultProxies strips credentials and readInstalledPluginProviders normalizes ids", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-cfg-read-"));
  await writeFile(
    join(dir, "providers.json"),
    JSON.stringify({
      providers: [
        { id: "codex", proxy: "socks5://user:pass@203.0.113.20:1080" },
        { id: "claude", proxy: "direct" },
      ],
    }),
  );
  await writeFile(
    join(dir, "plugin-providers.json"),
    JSON.stringify([
      { id: "plugin:custom-oauth", name: "Custom OAuth" },
      { id: "invalid id!", name: "Ignored" },
    ]),
  );

  const env = { MAGPIE_CONFIG_DIR: dir };
  const defaults = await readProviderDefaultProxies(env);
  assert.deepEqual(defaults, {
    codex: "socks5://203.0.113.20:1080",
    claude: "direct",
  });

  const plugins = await readInstalledPluginProviders(env);
  assert.deepEqual(plugins, [{ id: "custom-oauth", name: "Custom OAuth", mode: "plugin" }]);
});
