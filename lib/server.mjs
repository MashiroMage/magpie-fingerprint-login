import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve, sep } from "node:path";
import { launchLoginBrowser } from "./browser.mjs";
import { listMagpieAccounts } from "./accounts.mjs";
import { readInstalledPluginProviders, readProviderDefaultProxies } from "./magpie-config.mjs";
import { detectEnvironment, installChromium } from "./environment.mjs";
import { SigninSessionManager } from "./signin-session.mjs";
import { addProxy, addProxies, deleteProxy, findProxy, loadProxies, publicProxy, recordProxyTest, testProxy, updateProxy } from "./proxies.mjs";
import { cleanupSessionRoot, ensureDataRoot } from "./paths.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(ROOT, "..", "web");
const NATIVE_PROVIDERS = new Set(["codex", "claude", "gemini", "antigravity", "copilot", "zed", "factory", "mimo", "workbuddy", "workbuddy-ai"]);
const DEFAULT_PROVIDERS = [
  { id: "codex", name: "Codex", mode: "native" },
  { id: "claude", name: "Claude", mode: "native" },
  { id: "gemini", name: "Gemini", mode: "native" },
  { id: "antigravity", name: "Antigravity", mode: "native" },
  { id: "copilot", name: "Copilot", mode: "native" },
  { id: "workbuddy", name: "WorkBuddy", mode: "native" },
  { id: "zed", name: "Zed", mode: "native" },
  { id: "factory", name: "Factory", mode: "native" },
  { id: "mimo", name: "MiMo", mode: "native" },
];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

function writeJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function allowSandboxRequest(req, res) {
  const origin = String(req.headers.origin || "");
  if (origin !== "null") return false;
  res.setHeader("access-control-allow-origin", "null");
  res.setHeader("access-control-allow-headers", "content-type, x-fingerprint-login-token");
  res.setHeader("access-control-allow-methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("access-control-max-age", "600");
  res.setHeader("vary", "Origin");
  return true;
}

function errorJson(res, status, code, message = code) {
  writeJson(res, status, { ok: false, error: code, message });
}

function tokenOf(req) {
  const raw = req.headers["x-fingerprint-login-token"];
  return typeof raw === "string" ? raw : "";
}

function authorized(req, token) {
  return tokenOf(req) === token;
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.length > 256 * 1024) throw new Error("body_too_large");
  return JSON.parse(text);
}

async function serveStatic(res, path, token, origin = "") {
  let decoded = path;
  try { decoded = decodeURIComponent(path); } catch { return errorJson(res, 400, "bad_url"); }
  if (decoded.includes("\0")) return errorJson(res, 400, "bad_url");
  const file = decoded === "/" ? join(WEB, "index.html") : resolve(WEB, decoded.replace(/^\/+/, ""));
  if (file !== WEB && !file.startsWith(`${WEB}${sep}`)) return errorJson(res, 404, "not_found");
  try {
    let body = await readFile(file);
    if (file.endsWith("index.html")) {
      body = Buffer.from(body.toString("utf8").replace("__FINGERPRINT_LOGIN_TOKEN__", token));
    }
    const selfSource = origin ? `'self' ${origin}` : "'self'";
    res.writeHead(200, {
      "content-type": MIME[file.slice(file.lastIndexOf("."))] || "application/octet-stream",
      "cache-control": "no-store",
      "content-security-policy": `default-src ${selfSource}; img-src ${selfSource} data:; style-src ${selfSource} 'unsafe-inline'; script-src ${selfSource}; connect-src ${selfSource}`,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    res.end(body);
  } catch (error) {
    errorJson(res, error?.code === "ENOENT" ? 404 : 500, "not_found");
  }
}

function safeProviders(value) {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const rawId = typeof entry?.id === "string" ? entry.id.trim().toLowerCase().slice(0, 80) : "";
    const isPluginPrefixed = rawId.startsWith("plugin:");
    const id = rawId.replace(/^plugin:/, "");
    const name = typeof entry?.name === "string" ? entry.name.trim().slice(0, 120) : "";
    if (!isPluginPrefixed && !NATIVE_PROVIDERS.has(id) && entry?.mode !== "plugin" && entry?.mode !== "native") {
      return null;
    }
    const mode = entry?.mode === "native" || entry?.mode === "plugin"
      ? entry.mode
      : isPluginPrefixed
        ? "plugin"
        : "native";
    return { id, name, mode };
  }).filter((entry) => entry && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(entry.id));
}

async function listenServer(server, port) {
  await new Promise((resolve, reject) => {
    const onError = (error) => { server.off("listening", onListening); reject(error); };
    const onListening = () => { server.off("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

export async function startServer({ port = 3496, env = process.env } = {}) {
  const root = await ensureDataRoot(env);
  await cleanupSessionRoot(root);
  const token = randomBytes(24).toString("base64url");
  const providers = [...DEFAULT_PROVIDERS];
  const mergedProviders = async () => {
    const [fromPlugins, providerProxies] = await Promise.all([
      readInstalledPluginProviders(env),
      readProviderDefaultProxies(env),
    ]);
    const out = providers.map((item) => ({ ...item }));
    for (const p of fromPlugins) {
      const existing = out.find((item) => item.id === p.id);
      if (!existing) out.push({ ...p });
      else if (p.mode === "plugin" && !NATIVE_PROVIDERS.has(p.id)) existing.mode = "plugin";
    }
    return out.map((item) => ({
      ...item,
      magpieProxy: providerProxies[item.id] || null,
    }));
  };
  let environmentJob = null;
  const sessions = new SigninSessionManager({
    env,
    browserFactory: ({ url, proxy, onCallback }) => launchLoginBrowser({ env, url, proxy, onCallback }),
  });
  const server = createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`); }
    catch { return errorJson(res, 400, "bad_url"); }

    const sandboxRequest = allowSandboxRequest(req, res);
    if (sandboxRequest && url.pathname.startsWith("/api/") && req.method === "OPTIONS") {
      res.writeHead(204, { "cache-control": "no-store" });
      return res.end();
    }

    if (url.pathname === "/healthz") return writeJson(res, 200, { ok: true, service: "fingerprint-login" });
    if (url.pathname.startsWith("/api/") && !authorized(req, token)) return errorJson(res, 403, "unauthorized");
    const serviceOrigin = `http://127.0.0.1:${server.address()?.port || port}`;
    if (url.pathname === "/") return serveStatic(res, "/", token, serviceOrigin);
    if (!url.pathname.startsWith("/api/")) return serveStatic(res, url.pathname, token, serviceOrigin);

    try {
      if (url.pathname === "/api/state" && req.method === "GET") {
        return writeJson(res, 200, { ok: true, session: sessions.status(), providers, browser: { temporaryProfile: true } });
      }
      if (url.pathname === "/api/environment" && req.method === "GET") {
        return writeJson(res, 200, { ok: true, environment: await detectEnvironment(env), installJob: environmentJob });
      }
      if (url.pathname === "/api/environment/install" && req.method === "POST") {
        if (environmentJob?.state === "running") return errorJson(res, 409, "environment_install_busy", "Environment installation is already running.");
        const job = {
          id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
          state: "running",
          startedAt: new Date().toISOString(),
          finishedAt: null,
          error: null,
          output: "",
        };
        environmentJob = job;
        void (async () => {
          try {
            const result = await installChromium(env);
            job.state = result.ok ? "done" : "error";
            job.error = result.ok ? null : result.error;
            job.output = String(result.output || "").slice(-6000);
          } catch (error) {
            job.state = "error";
            job.error = "install_failed";
            job.output = String(error?.message || error).slice(-6000);
          } finally {
            job.finishedAt = new Date().toISOString();
          }
        })();
        return writeJson(res, 202, { ok: true, installJob: job });
      }
      if (url.pathname === "/api/providers") {
        if (req.method === "GET") return writeJson(res, 200, { ok: true, providers: await mergedProviders() });
        if (req.method === "POST") {
          providers.push(...safeProviders((await readJson(req)).providers).filter((p) => !providers.some((x) => x.id === p.id)));
          return writeJson(res, 200, { ok: true, providers: await mergedProviders() });
        }
        return errorJson(res, 405, "method_not_allowed");
      }
      if (url.pathname === "/api/accounts" && req.method === "GET") {
        return writeJson(res, 200, { ok: true, accounts: await listMagpieAccounts(env) });
      }
      if (url.pathname === "/api/proxies" && req.method === "GET") {
        return writeJson(res, 200, { ok: true, proxies: (await loadProxies(root)).map(publicProxy) });
      }
      if (url.pathname === "/api/proxies" && req.method === "POST") {
        return writeJson(res, 201, { ok: true, proxy: await addProxy(root, await readJson(req)) });
      }
      if (url.pathname === "/api/proxies/bulk" && req.method === "POST") {
        return writeJson(res, 201, { ok: true, ...(await addProxies(root, await readJson(req))) });
      }
      const proxyMatch = url.pathname.match(/^\/api\/proxies\/([^/]+)(?:\/(test))?$/);
      if (proxyMatch) {
        const id = decodeURIComponent(proxyMatch[1]);
        if (proxyMatch[2] === "test" && req.method === "POST") {
          const proxy = findProxy(await loadProxies(root), id);
          if (!proxy) return errorJson(res, 404, "proxy_missing");
          const result = await testProxy(proxy);
          const updated = await recordProxyTest(root, id, result);
          return writeJson(res, 200, { ok: true, result, proxy: updated });
        }
        if (!proxyMatch[2] && req.method === "PATCH") return writeJson(res, 200, { ok: true, proxy: await updateProxy(root, id, await readJson(req)) });
        if (!proxyMatch[2] && req.method === "DELETE") return writeJson(res, 200, await deleteProxy(root, id));
      }
      if (url.pathname === "/api/login/start" && req.method === "POST") {
        const body = await readJson(req);
        const proxy = body.proxyId ? findProxy(await loadProxies(root), String(body.proxyId)) : null;
        const cleanProvider = String(body.provider || "").trim().toLowerCase().replace(/^plugin:/, "");
        const known = (await mergedProviders()).find((item) => item.id === cleanProvider);
        const resolvedMode = known?.mode || (NATIVE_PROVIDERS.has(cleanProvider) ? "native" : (body.mode === "native" ? "native" : "plugin"));
        const flow = await sessions.start({
          provider: cleanProvider,
          mode: resolvedMode,
          browserMode: body.browserMode,
          account: resolvedMode === "plugin" ? body.account : "",
          proxy,
        });
        return writeJson(res, 202, { ok: true, session: flow });
      }
      const sessionMatch = url.pathname.match(/^\/api\/login\/([^/]+)(?:\/(action|input|screenshot|cancel))?$/);
      if (sessionMatch) {
        const id = decodeURIComponent(sessionMatch[1]);
        const action = sessionMatch[2];
        if (!action && req.method === "GET") return writeJson(res, 200, { ok: true, session: sessions.get(id) ? sessions.status() : null });
        if (action === "screenshot" && req.method === "GET") return writeJson(res, 200, { ok: true, screenshot: await sessions.snapshot(id) });
        if (action === "input" && req.method === "POST") return writeJson(res, 200, { ok: true, session: await sessions.submit(id, (await readJson(req)).text) });
        if (action === "action" && req.method === "POST") {
          const body = await readJson(req);
          const session = await sessions.browserAction(id, body.action, body.value);
          const screenshot = await sessions.snapshot(id).catch(() => null);
          return writeJson(res, 200, { ok: true, session, screenshot });
        }
        if (action === "cancel" && req.method === "POST") return writeJson(res, 200, { ok: true, session: await sessions.cancel(id) });
      }
      return errorJson(res, 404, "not_found");
    } catch (error) {
      const code = (typeof error?.code === "string" && /^[a-z0-9_]+$/i.test(error.code)
        ? error.code
        : String(error?.message || "request_failed").split(" ")[0]).slice(0, 80);
      const status = error?.status || ({ proxy_missing: 404, signin_busy: 409, browser_missing: 503 }[code] || 400);
      return errorJson(res, status, code, String(error?.message || code).slice(0, 300));
    }
  });
  await listenServer(server, port);
  return {
    port: server.address().port,
    token,
    close: async () => {
      await sessions.close();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
