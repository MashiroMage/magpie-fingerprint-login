import test from "node:test";
import assert from "node:assert/strict";
import { needsSocksTunnel, openSocksTunnel } from "../lib/socks-tunnel.mjs";

test("needsSocksTunnel matches authenticated SOCKS5 proxies only", () => {
  assert.equal(needsSocksTunnel(null), false);
  assert.equal(needsSocksTunnel({ type: "http", host: "127.0.0.1", port: 8080, username: "u" }), false);
  assert.equal(needsSocksTunnel({ type: "socks5", host: "127.0.0.1", port: 1080 }), false);
  assert.equal(needsSocksTunnel({ type: "socks5", host: "127.0.0.1", port: 1080, username: "u", password: "p" }), true);
  assert.equal(needsSocksTunnel({ type: "socks5", host: "127.0.0.1", port: 1080, password: "p" }), true);
});

test("openSocksTunnel binds on loopback and closes cleanly", async () => {
  const tunnel = await openSocksTunnel({ type: "socks5", host: "127.0.0.1", port: 1, username: "u", password: "p" });
  try {
    assert.ok(Number.isInteger(tunnel.port) && tunnel.port > 0);
    assert.equal(tunnel.url, `http://127.0.0.1:${tunnel.port}`);
  } finally {
    await tunnel.close();
  }
});
