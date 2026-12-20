import { mkdir, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function dataRoot(env = process.env) {
  if (typeof env.MAGPIE_FINGERPRINT_LOGIN_DATA === "string" && env.MAGPIE_FINGERPRINT_LOGIN_DATA.trim()) {
    return resolve(env.MAGPIE_FINGERPRINT_LOGIN_DATA.trim());
  }
  const config = env.MAGPIE_CONFIG_DIR || env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(config, "magpie-fingerprint-login");
}

export async function ensureDataRoot(env = process.env) {
  const root = dataRoot(env);
  await mkdir(root, { recursive: true, mode: 0o700 });
  return root;
}

export function proxyFile(root) {
  return join(root, "proxies.json");
}

export function sessionRoot(root) {
  return join(root, "sessions");
}

export async function cleanupSessionRoot(root) {
  const dir = sessionRoot(root);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  await Promise.all(entries.map((entry) => rm(join(dir, entry.name), { recursive: true, force: true }).catch(() => {})));
}

export async function removeSessionDir(dir) {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
