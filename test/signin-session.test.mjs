import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { commandFor, findDeviceCode, findUrls, parseSignedInUser, SigninSessionManager } from "../lib/signin-session.mjs";

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = { writable: true, values: [], write(value) { this.values.push(value); } };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => child.emit("close", 1);
  return child;
}

test("commands and URL parsing cover native and plugin sign-in", () => {
  assert.deepEqual(commandFor({ provider: "codex", mode: "native" }), ["accounts", "add", "codex"]);
  assert.deepEqual(commandFor({ provider: "workbuddy", mode: "native" }), ["accounts", "signin", "workbuddy"]);
  assert.deepEqual(commandFor({ provider: "plugin:qoder", mode: "plugin", account: "u@example.com" }), ["plugin", "login", "qoder", "--no-open", "--account", "u@example.com"]);
  assert.deepEqual(findUrls("open https://example.test/login?x=1, now"), ["https://example.test/login?x=1"]);
  assert.equal(findDeviceCode("Enter the code ABCD-1234 in your browser"), "ABCD-1234");
});

test("local browserMode skips gateway browser launch and syncs proxy on completion", async () => {
  let child;
  let browserLaunched = 0;
  let synced = null;
  let call = 0;
  const manager = new SigninSessionManager({
    env: {},
    cli: "magpie",
    spawnImpl: () => { child = fakeChild(); return child; },
    listAccountsImpl: async () => {
      call += 1;
      return call === 1 ? [] : [{ provider: "codex", user: "fresh@example.com" }];
    },
    syncProxyImpl: async (payload) => { synced = payload; return { synced: true, proxy: "http://198.51.100.10:8080" }; },
    browserFactory: async () => { browserLaunched += 1; return {}; },
  });
  const started = await manager.start({
    provider: "codex",
    mode: "native",
    browserMode: "local",
    proxy: { type: "http", host: "198.51.100.10", port: 8080 },
  });
  child.stdout.emit("data", "Open https://example.test/auth and enter the code WXYZ-9999\n");
  await new Promise((resolve) => setImmediate(resolve));
  const session = manager.get(started.id);
  assert.equal(session.state, "waiting");
  assert.equal(session.code, "WXYZ-9999");
  assert.equal(browserLaunched, 0);
  child.emit("close", 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(manager.get(started.id).state, "done");
  assert.equal(synced?.user, "fresh@example.com");
  await manager.close();
});

test("parseSignedInUser extracts Team, renewed, aliased, and first accounts from Magpie stdout", () => {
  assert.equal(
    parseSignedInUser(["✓ added user@example.com · Team · use it: magpie accounts switch codex user@example.com · Team"], "codex"),
    "user@example.com · Team",
  );
  assert.equal(
    parseSignedInUser(["✓ My Alias (user@example.com · Team) is already listed — its sign-in was renewed"], "codex"),
    "user@example.com · Team",
  );
  assert.equal(
    parseSignedInUser(["✓ codex is signed in as fresh@example.com"], "codex"),
    "fresh@example.com",
  );
  assert.equal(
    parseSignedInUser(["✓ added octocat · with the other Copilot accounts in magpie's window"], "copilot"),
    "octocat",
  );
});

test("stdout account parsing binds Team account proxy before session marks done", async () => {
  let child;
  let synced = null;
  let stateDuringSync = "";
  const manager = new SigninSessionManager({
    env: {},
    cli: "magpie",
    spawnImpl: () => { child = fakeChild(); return child; },
    // Simulate magpie accounts --json failing/timing out completely.
    listAccountsImpl: async () => [],
    syncProxyImpl: async (payload) => {
      stateDuringSync = manager.get(started.id).state;
      synced = payload;
      return { synced: true, proxy: "socks5://198.51.100.10:1080" };
    },
    browserFactory: async () => ({}),
  });
  const started = await manager.start({
    provider: "codex",
    mode: "native",
    browserMode: "local",
    proxy: { type: "socks5", host: "198.51.100.10", port: 1080 },
  });
  child.stdout.emit("data", "✓ added alice@example.com · Team · use it: magpie accounts switch codex alice@example.com · Team\n");
  child.emit("close", 0);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.notEqual(stateDuringSync, "done");
  assert.equal(manager.get(started.id).state, "done");
  assert.equal(synced?.user, "alice@example.com · Team");
  assert.equal(manager.get(started.id).proxySynced?.synced, true);
  await manager.close();
});

test("a callback is submitted and the browser closes when magpie exits", async () => {
  let child;
  let closed = 0;
  const manager = new SigninSessionManager({
    env: {},
    cli: "magpie",
    listAccountsImpl: async () => [],
    syncProxyImpl: async () => ({ synced: false }),
    spawnImpl: () => { child = fakeChild(); return child; },
    browserFactory: async ({ onCallback }) => ({
      fingerprint: { id: "test" },
      close: async () => { closed += 1; },
      click: async () => {},
      type: async () => {},
      press: async () => {},
      scroll: async () => {},
      reload: async () => {},
      back: async () => {},
      snapshot: async () => ({ screenshot: "" }),
      onCallback,
    }),
  });
  const started = await manager.start({ provider: "codex", mode: "native" });
  child.stdout.emit("data", "Callback listener http://127.0.0.1:1455/callback\n");
  child.stdout.emit("data", "Open https://example.test/auth\n");
  await new Promise((resolve) => setImmediate(resolve));
  const session = manager.get(started.id);
  assert.equal(session.state, "browser");
  assert.equal(session.url, "https://example.test/auth");
  await manager.browserAction(started.id, "scroll", [0, 240]);
  await manager.browserAction(started.id, "reload");
  await manager.browserAction(started.id, "back");
  await manager.submit(started.id, "http://127.0.0.1/callback?code=abc");
  assert.equal(child.stdin.values[0], "http://127.0.0.1/callback?code=abc\n");
  child.emit("close", 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.get(started.id).state, "done");
  assert.equal(closed, 1);
  await manager.close();
});
