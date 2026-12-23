import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

function isFile(path) {
  try { return Boolean(path) && existsSync(path) && statSync(path).isFile(); } catch { return false; }
}

export function magpieCli(env = process.env) {
  const configured = [env.MAGPIE_CLI, env.MAGPIE_EXE]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .find((v) => v && !/^(?:0|1|true|false)$/i.test(v));
  if (configured) return configured;
  const windows = process.platform === "win32";
  const names = windows ? ["magpie.com", "magpie.exe"] : ["magpie"];
  const paths = String(env.PATH || "").split(delimiter).filter(Boolean).flatMap((dir) => names.map((name) => join(dir, name)));
  if (windows && env.LOCALAPPDATA) paths.push(...names.map((name) => join(env.LOCALAPPDATA, "Programs", "magpie", name)));
  if (!windows) paths.push(join(env.HOME || homedir(), ".local", "bin", "magpie"), "/usr/local/bin/magpie");
  return paths.find(isFile) || (windows ? "magpie.exe" : "magpie");
}
