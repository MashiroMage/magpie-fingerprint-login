import { randomUUID } from "node:crypto";
import { readFile, writeFile, rename } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { proxyFile } from "./paths.mjs";
import { dialThroughSocks5 } from "./socks-tunnel.mjs";

const TYPES = new Set(["http", "https", "socks5"]);

function cleanText(value, max = 200) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function normalizeProxy(input, previous = {}) {
  const type = cleanText(input?.type || previous.type, 16).toLowerCase();
  const host = cleanText(input?.host || previous.host, 255);
  const port = Number(input?.port ?? previous.port);
  if (!TYPES.has(type)) throw new Error("proxy_type_invalid");
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("proxy_address_invalid");
  return {
    id: cleanText(input?.id || previous.id, 80) || randomUUID(),
    name: cleanText(input?.name || previous.name, 120) || `${type}://${host}:${port}`,
    type,
    host,
    port,
    username: cleanText(input?.username ?? previous.username, 160),
    password: cleanText(input?.password ?? previous.password, 300),
    lastTest: input?.lastTest !== undefined ? input.lastTest : (previous.lastTest || null),
    updatedAt: new Date().toISOString(),
    createdAt: previous.createdAt || new Date().toISOString(),
  };
}

export function publicProxy(proxy) {
  if (!proxy) return null;
  return {
    id: proxy.id,
    name: proxy.name,
    type: proxy.type,
    host: proxy.host,
    port: proxy.port,
    username: proxy.username ? "saved" : "",
    createdAt: proxy.createdAt,
    updatedAt: proxy.updatedAt,
    lastTest: proxy.lastTest || null,
  };
}

export async function loadProxies(root) {
  try {
    const value = JSON.parse(await readFile(proxyFile(root), "utf8"));
    return Array.isArray(value) ? value : [];
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

async function saveProxies(root, proxies) {
  const file = proxyFile(root);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(proxies, null, 2), { mode: 0o600 });
  await rename(temp, file);
}

export async function addProxy(root, input) {
  const proxies = await loadProxies(root);
  const proxy = normalizeProxy(input);
  proxies.push(proxy);
  await saveProxies(root, proxies);
  return publicProxy(proxy);
}

export async function updateProxy(root, id, input) {
  const proxies = await loadProxies(root);
  const index = proxies.findIndex((proxy) => proxy.id === id);
  if (index < 0) throw new Error("proxy_missing");
  const proxy = normalizeProxy({ ...input, id }, proxies[index]);
  proxies[index] = proxy;
  await saveProxies(root, proxies);
  return publicProxy(proxy);
}

export async function recordProxyTest(root, id, result) {
  const proxies = await loadProxies(root);
  const index = proxies.findIndex((proxy) => proxy.id === id);
  if (index < 0) return null;
  proxies[index] = {
    ...proxies[index],
    lastTest: {
      ok: Boolean(result?.ok),
      latencyMs: Number.isFinite(result?.latencyMs) ? result.latencyMs : null,
      ip: result?.ip || null,
      country: result?.country || null,
      timezone: result?.timezone || null,
      error: result?.error || null,
      testedAt: new Date().toISOString(),
    },
    updatedAt: new Date().toISOString(),
  };
  await saveProxies(root, proxies);
  return publicProxy(proxies[index]);
}

export async function deleteProxy(root, id) {
  const proxies = await loadProxies(root);
  const next = proxies.filter((proxy) => proxy.id !== id);
  if (next.length === proxies.length) throw new Error("proxy_missing");
  await saveProxies(root, next);
  return { deleted: true };
}

export function findProxy(proxies, id) {
  return proxies.find((proxy) => proxy.id === id) || null;
}

function proxyKey(proxy) {
  return [proxy.type, proxy.host.toLowerCase(), proxy.port, proxy.username || ""].join("|");
}

export function parseProxyLine(line, defaultType = "http") {
  const raw = String(line ?? "").trim();
  if (!raw || raw.startsWith("#")) return null;
  const fallback = cleanText(defaultType, 16).toLowerCase();
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `${fallback}://${raw}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error("proxy_address_invalid");
  }
  const type = url.protocol.slice(0, -1).toLowerCase();
  if (!TYPES.has(type) || !url.hostname || !url.port) throw new Error("proxy_address_invalid");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("proxy_address_invalid");
  let username = "";
  let password = "";
  try {
    username = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    throw new Error("proxy_address_invalid");
  }
  return normalizeProxy({
    name: `${type}://${host}:${port}`,
    type,
    host,
    port,
    username,
    password,
  });
}

export function parseProxyLines(text, defaultType = "http") {
  const entries = [];
  const errors = [];
  const lines = String(text ?? "").split(/\r?\n/);
  if (lines.length > 500) errors.push({ line: 501, value: "", error: "proxy_import_too_many" });
  for (let index = 0; index < Math.min(lines.length, 500); index += 1) {
    const line = lines[index].trim();
    if (!line || line.startsWith("#")) continue;
    try {
      entries.push({ line: index + 1, proxy: parseProxyLine(line, defaultType) });
    } catch (error) {
      errors.push({ line: index + 1, value: line.slice(0, 240), error: String(error?.message || "proxy_address_invalid") });
    }
  }
  return { entries, errors };
}

export async function addProxies(root, { text, type = "http" } = {}) {
  const parsed = parseProxyLines(text, type);
  const proxies = await loadProxies(root);
  const seen = new Set(proxies.map(proxyKey));
  const added = [];
  const skipped = [];
  for (const entry of parsed.entries) {
    const key = proxyKey(entry.proxy);
    if (seen.has(key)) {
      skipped.push({ line: entry.line, name: entry.proxy.name });
      continue;
    }
    seen.add(key);
    proxies.push(entry.proxy);
    added.push(entry.proxy);
  }
  if (added.length) await saveProxies(root, proxies);
  return {
    added: added.map(publicProxy),
    skipped,
    errors: parsed.errors,
  };
}

export function proxyUrlString(proxy) {
  if (!proxy) return "";
  const user = proxy.username
    ? `${encodeURIComponent(proxy.username)}${proxy.password ? `:${encodeURIComponent(proxy.password)}` : ""}@`
    : "";
  const host = proxy.host.includes(":") && !proxy.host.startsWith("[") ? `[${proxy.host}]` : proxy.host;
  return `${proxy.type}://${user}${host}:${proxy.port}`;
}

export const LOOPBACK_BYPASS = "localhost,127.0.0.1,::1,[::1]";

export function toPlaywrightProxy(proxy) {
  if (!proxy) return null;
  const scheme = proxy.type === "socks5" ? "socks5" : proxy.type;
  const host = proxy.host.includes(":") && !proxy.host.startsWith("[") ? `[${proxy.host}]` : proxy.host;
  return {
    server: `${scheme}://${host}:${proxy.port}`,
    bypass: LOOPBACK_BYPASS,
    ...(proxy.username ? { username: proxy.username } : {}),
    ...(proxy.password ? { password: proxy.password } : {}),
  };
}

export function proxyEnvironment(proxy, env = process.env) {
  const next = { ...env };
  if (!proxy) {
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
      delete next[key];
    }
    return next;
  }
  const url = proxyUrlString(proxy);
  const existingNoProxy = String(next.NO_PROXY || next.no_proxy || "").trim();
  const noProxy = existingNoProxy
    ? `${existingNoProxy},localhost,127.0.0.1,::1`
    : "localhost,127.0.0.1,::1";
  return {
    ...next,
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    all_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}

function tcpReachable(proxy, timeoutMs = 3500) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.createConnection({ host: proxy.host, port: proxy.port });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => finish({ ok: false, error: "timeout", latencyMs: Date.now() - started }));
    socket.once("connect", () => finish({ ok: true, latencyMs: Date.now() - started }));
    socket.once("error", (error) => finish({ ok: false, error: String(error?.code || error?.message || "connect_failed").slice(0, 80), latencyMs: Date.now() - started }));
  });
}

async function probeExitGeo(proxy, timeoutMs = 4500) {
  const targetHost = "ip-api.com";
  const targetPath = "/json/?fields=status,countryCode,timezone,query";
  const parsePayload = (text) => {
    try {
      const json = JSON.parse(text);
      if (json?.status !== "success") return null;
      return {
        ip: typeof json.query === "string" ? json.query : null,
        country: typeof json.countryCode === "string" ? json.countryCode : null,
        timezone: typeof json.timezone === "string" ? json.timezone : null,
      };
    } catch {
      return null;
    }
  };

  if (proxy.type === "socks5") {
    let socket;
    try {
      socket = await dialThroughSocks5(proxy, targetHost, 80, timeoutMs);
      return await new Promise((resolve) => {
        const req = http.request({
          host: targetHost,
          port: 80,
          path: targetPath,
          method: "GET",
          headers: { host: targetHost, "user-agent": "magpie-fingerprint-login" },
          createConnection: () => socket,
        }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve(parsePayload(Buffer.concat(chunks).toString("utf8"))));
        });
        req.setTimeout(timeoutMs, () => { req.destroy(); resolve(null); });
        req.on("error", () => resolve(null));
        req.end();
      });
    } catch {
      socket?.destroy?.();
      return null;
    }
  }

  return new Promise((resolve) => {
    const headers = { host: targetHost, "user-agent": "magpie-fingerprint-login" };
    if (proxy.username || proxy.password) {
      headers["proxy-authorization"] = `Basic ${Buffer.from(`${proxy.username || ""}:${proxy.password || ""}`).toString("base64")}`;
    }
    const req = http.request({
      host: proxy.host,
      port: proxy.port,
      method: "GET",
      path: `http://${targetHost}${targetPath}`,
      headers,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(parsePayload(Buffer.concat(chunks).toString("utf8"))));
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
    req.end();
  });
}

export async function testProxy(proxy, { probeGeo = true, geoTimeoutMs = 4500 } = {}) {
  const tcp = await tcpReachable(proxy);
  if (!tcp.ok) return tcp;
  if (!probeGeo) return tcp;
  const geo = await probeExitGeo(proxy, geoTimeoutMs).catch(() => null);
  return {
    ...tcp,
    ip: geo?.ip || null,
    country: geo?.country || null,
    timezone: geo?.timezone || null,
  };
}
