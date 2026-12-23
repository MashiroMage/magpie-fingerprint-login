import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { proxyUrlString } from "./proxies.mjs";

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function magpieConfigDir(env = process.env) {
  if (typeof env.MAGPIE_CONFIG_DIR === "string" && env.MAGPIE_CONFIG_DIR.trim()) {
    return env.MAGPIE_CONFIG_DIR.trim();
  }
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  return join(base, "magpie");
}

export function providersJsonPath(env = process.env) {
  return join(magpieConfigDir(env), "providers.json");
}

function matchesProviderEntry(entry, providerId) {
  const id = String(entry?.id || "").trim().toLowerCase();
  const clean = String(providerId || "").trim().toLowerCase().replace(/^plugin:/, "");
  if (!id || !clean) return false;
  return id === clean || id === `plugin:${clean}`;
}

export async function readInstalledPluginProviders(env = process.env) {
  try {
    const raw = JSON.parse(await readFile(join(magpieConfigDir(env), "plugin-providers.json"), "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw
      .map((entry) => ({
        id: String(entry?.id || entry?.ID || "").trim().toLowerCase().replace(/^plugin:/, ""),
        name: String(entry?.name || entry?.Name || entry?.id || entry?.ID || "").trim(),
        mode: "plugin",
      }))
      .filter((entry) => /^[a-z0-9][a-z0-9._-]{0,79}$/.test(entry.id));
  } catch {
    return [];
  }
}

export async function readProviderDefaultProxies(env = process.env) {
  const result = {};
  try {
    const doc = JSON.parse(await readFile(providersJsonPath(env), "utf8"));
    const list = Array.isArray(doc?.providers) ? doc.providers : Array.isArray(doc) ? doc : [];
    for (const entry of list) {
      const id = String(entry?.id || "").trim().toLowerCase().replace(/^plugin:/, "");
      const proxy = typeof entry?.proxy === "string" ? entry.proxy.trim() : "";
      if (id && proxy) {
        try {
          const parsed = new URL(proxy);
          result[id] = `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
        } catch {
          result[id] = proxy;
        }
      }
    }
  } catch {
    // Best effort only.
  }
  return result;
}

export async function bindAccountProxy({ env = process.env, provider, user, proxy } = {}) {
  const accountKey = String(user || "").trim().toLowerCase();
  const providerId = String(provider || "").trim().toLowerCase().replace(/^plugin:/, "");
  if (!accountKey || !providerId || RESERVED_KEYS.has(accountKey)) {
    return { synced: false, reason: "missing_identity" };
  }
  const file = providersJsonPath(env);
  let doc;
  try {
    doc = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      doc = { providers: [] };
    } else {
      return { synced: false, reason: "providers_unreadable" };
    }
  }
  const list = Array.isArray(doc?.providers) ? doc.providers : Array.isArray(doc) ? doc : null;
  if (!list) return { synced: false, reason: "providers_invalid" };

  let target = list.find((entry) => matchesProviderEntry(entry, providerId));
  if (!target || typeof target !== "object") {
    target = { id: providerId, accountProxies: {} };
    list.push(target);
  }

  const nextValue = proxy ? proxyUrlString(proxy) : "direct";
  if (!target.accountProxies || typeof target.accountProxies !== "object" || Array.isArray(target.accountProxies)) {
    target.accountProxies = {};
  }
  if (target.accountProxies[accountKey] === nextValue) {
    return { synced: true, unchanged: true, provider: target.id, account: accountKey, proxy: proxy ? `${proxy.type}://${proxy.host}:${proxy.port}` : "direct" };
  }

  target.accountProxies[accountKey] = nextValue;
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, file);
  return { synced: true, unchanged: false, provider: target.id, account: accountKey, proxy: proxy ? `${proxy.type}://${proxy.host}:${proxy.port}` : "direct" };
}
