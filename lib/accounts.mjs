import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { magpieCli } from "./magpie-cli.mjs";

const execFileAsync = promisify(execFile);
const ACCOUNT_CACHE_MS = 4_000;
let cache = { at: 0, value: [] };

function safeText(value, max = 240) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function normalizeAccount(value) {
  const provider = safeText(value?.agent || value?.provider, 80).toLowerCase().replace(/^plugin:/, "");
  const user = safeText(value?.user || value?.account, 240);
  if (!provider || !user) return null;
  const alias = safeText(value?.alias, 160);
  return {
    id: `${provider}:${user}`,
    provider,
    user,
    alias,
    label: alias || user,
    active: value?.active === true,
    on: value?.on !== false,
  };
}

export function projectAccounts(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.map(normalizeAccount).filter((account) => {
    if (!account || seen.has(account.id)) return false;
    seen.add(account.id);
    return true;
  });
}

export async function listMagpieAccounts(env = process.env, { force = false } = {}) {
  const now = Date.now();
  if (!force && now - cache.at < ACCOUNT_CACHE_MS) return cache.value;
  try {
    const result = await execFileAsync(magpieCli(env), ["accounts", "--json"], {
      env,
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    const parsed = JSON.parse(String(result.stdout || "[]"));
    cache = { at: now, value: projectAccounts(parsed) };
  } catch {
    // A provider may have no accounts yet, or an older Magpie may not expose
    // JSON output. The login page can still create a new account.
    cache = { at: now, value: [] };
  }
  return cache.value;
}

export function resetAccountCache() {
  cache = { at: 0, value: [] };
}
