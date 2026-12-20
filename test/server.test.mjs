import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../lib/server.mjs";

test("server exposes a token-protected health and UI service", async () => {
  const data = await mkdtemp(join(tmpdir(), "magpie-fingerprint-server-"));
  const service = await startServer({ port: 0, env: { MAGPIE_FINGERPRINT_LOGIN_DATA: data } });
  try {
    const health = await fetch(`http://127.0.0.1:${service.port}/healthz`);
    assert.equal(health.status, 200);
    const root = await fetch(`http://127.0.0.1:${service.port}/`, { headers: { "x-fingerprint-login-token": service.token } });
    assert.equal(root.status, 200);
    const html = await root.text();
    assert.match(html, /Fingerprint Login/);
    assert.doesNotMatch(html, /type="submit"/i);
    assert.match(root.headers.get("content-security-policy") || "", new RegExp(`connect-src 'self' http://127\\.0\\.0\\.1:${service.port}`));
    const asset = await fetch(`http://127.0.0.1:${service.port}/app.js`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-type"), /javascript/);
    const denied = await fetch(`http://127.0.0.1:${service.port}/api/state`);
    assert.equal(denied.status, 403);
    const preflight = await fetch(`http://127.0.0.1:${service.port}/api/state`, {
      method: "OPTIONS",
      headers: {
        origin: "null",
        "access-control-request-method": "GET",
        "access-control-request-headers": "content-type, x-fingerprint-login-token",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "null");
    assert.match(preflight.headers.get("access-control-allow-methods"), /GET/);
    const state = await fetch(`http://127.0.0.1:${service.port}/api/state`, { headers: { "x-fingerprint-login-token": service.token } });
    assert.equal((await state.json()).session.state, "idle");
    const sandboxState = await fetch(`http://127.0.0.1:${service.port}/api/state`, {
      headers: { origin: "null", "x-fingerprint-login-token": service.token },
    });
    assert.equal(sandboxState.status, 200);
    assert.equal(sandboxState.headers.get("access-control-allow-origin"), "null");
    const addRes = await fetch(`http://127.0.0.1:${service.port}/api/proxies`, {
      method: "POST",
      headers: { origin: "null", "content-type": "application/json", "x-fingerprint-login-token": service.token },
      body: JSON.stringify({ name: "Node A", type: "http", host: "127.0.0.1", port: 8080 }),
    });
    assert.equal(addRes.status, 201);
    assert.equal(addRes.headers.get("access-control-allow-origin"), "null");
    const bulkRes = await fetch(`http://127.0.0.1:${service.port}/api/proxies/bulk`, {
      method: "POST",
      headers: { origin: "null", "content-type": "application/json", "x-fingerprint-login-token": service.token },
      body: JSON.stringify({ text: "198.51.100.10:8080\n198.51.100.11:8081", type: "http" }),
    });
    assert.equal(bulkRes.status, 201);
    assert.equal((await bulkRes.json()).added.length, 2);
    const provRes = await fetch(`http://127.0.0.1:${service.port}/api/providers`, {
      method: "POST",
      headers: { origin: "null", "content-type": "application/json", "x-fingerprint-login-token": service.token },
      body: JSON.stringify({ providers: [{ id: "plugin:custom-oauth", name: "Custom OAuth" }] }),
    });
    assert.equal(provRes.status, 200);
    const provBody = await provRes.json();
    assert.ok(provBody.providers.some((p) => p.id === "custom-oauth" && p.mode === "plugin"));
    const environment = await fetch(`http://127.0.0.1:${service.port}/api/environment`, { headers: { "x-fingerprint-login-token": service.token } });
    const environmentBody = await environment.json();
    assert.equal(environment.status, 200);
    assert.equal(typeof environmentBody.environment.browser.installed, "boolean");
  } finally {
    await service.close();
  }
});
