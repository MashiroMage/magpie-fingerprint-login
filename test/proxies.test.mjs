import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addProxy, addProxies, deleteProxy, loadProxies, LOOPBACK_BYPASS, parseProxyLines, proxyEnvironment, toPlaywrightProxy } from "../lib/proxies.mjs";

test("proxy records are stored with secrets local and projected without them", async () => {
  const root = await mkdtemp(join(tmpdir(), "magpie-fingerprint-proxy-"));
  const proxy = await addProxy(root, { name: "Test", type: "http", host: "192.0.2.10", port: 8080, username: "u", password: "p" });
  assert.equal(proxy.username, "saved");
  assert.equal(proxy.password, undefined);
  const stored = JSON.parse(await readFile(join(root, "proxies.json"), "utf8"));
  assert.equal(stored[0].password, "p");
  assert.deepEqual(toPlaywrightProxy(stored[0]), { server: "http://192.0.2.10:8080", bypass: LOOPBACK_BYPASS, username: "u", password: "p" });
  await deleteProxy(root, proxy.id);
  assert.deepEqual(await loadProxies(root), []);
});

test("IPv6 proxy hosts are bracketed for Playwright", () => {
  assert.equal(toPlaywrightProxy({ type: "https", host: "2001:db8::10", port: 443 }).server, "https://[2001:db8::10]:443");
  assert.equal(toPlaywrightProxy({ type: "https", host: "2001:db8::10", port: 443 }).bypass, LOOPBACK_BYPASS);
  const env = proxyEnvironment({ type: "socks5", host: "198.51.100.10", port: 1080 }, {});
  assert.equal(env.HTTPS_PROXY, "socks5://198.51.100.10:1080");
  assert.match(env.NO_PROXY, /localhost/);
});

test("proxy lines import with a default type and skip duplicates", async () => {
  const root = await mkdtemp(join(tmpdir(), "magpie-fingerprint-proxy-bulk-"));
  const parsed = parseProxyLines("198.51.100.10:8080\n198.51.100.11:8081\nsocks5://203.0.113.20:1080\ninvalid", "http");
  assert.equal(parsed.entries.length, 3);
  assert.equal(parsed.errors.length, 1);
  const first = await addProxies(root, { text: "198.51.100.10:8080\n198.51.100.11:8081", type: "http" });
  const second = await addProxies(root, { text: "198.51.100.10:8080\n198.51.100.12:8082", type: "http" });
  assert.equal(first.added.length, 2);
  assert.equal(second.added.length, 1);
  assert.equal(second.skipped.length, 1);
});
