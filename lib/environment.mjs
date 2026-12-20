import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { findChromiumExecutable } from "./browser.mjs";
import { findXvfbExecutable } from "./xvfb.mjs";

const execFileAsync = promisify(execFile);

const INSTALLERS = [
  { id: "apt", command: "apt-get", prepare: ["update"], args: ["install", "-y", "chromium", "xvfb", "fonts-wqy-microhei"], label: "apt-get install -y chromium xvfb fonts-wqy-microhei" },
  { id: "dnf", command: "dnf", args: ["install", "-y", "chromium", "xorg-x11-server-Xvfb"], label: "dnf install -y chromium xorg-x11-server-Xvfb" },
  { id: "yum", command: "yum", args: ["install", "-y", "chromium", "xorg-x11-server-Xvfb"], label: "yum install -y chromium xorg-x11-server-Xvfb" },
  { id: "pacman", command: "pacman", args: ["-S", "--noconfirm", "chromium", "xorg-server-xvfb"], label: "pacman -S --noconfirm chromium xorg-server-xvfb" },
  { id: "apk", command: "apk", args: ["add", "chromium", "xvfb"], label: "apk add chromium xvfb" },
  { id: "zypper", command: "zypper", args: ["--non-interactive", "install", "chromium", "xorg-x11-server-extra"], label: "zypper --non-interactive install chromium xorg-x11-server-extra" },
];

async function commandAvailable(command) {
  try {
    await execFileAsync(process.platform === "win32" ? "where.exe" : "which", [command], { timeout: 3000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function availableInstaller(platform = process.platform) {
  if (platform !== "linux") return null;
  for (const installer of INSTALLERS) {
    if (await commandAvailable(installer.command)) return installer;
  }
  return null;
}

async function browserVersion(executable) {
  if (!executable) return "";
  try {
    const result = await execFileAsync(executable, ["--version"], { timeout: 5000, windowsHide: true, maxBuffer: 32 * 1024 });
    return String(result.stdout || result.stderr || "").trim().slice(0, 160);
  } catch {
    return "";
  }
}

async function hasCjkFonts() {
  if (process.platform !== "linux") return true;
  try {
    const result = await execFileAsync("fc-list", [":lang=zh"], { timeout: 3000, maxBuffer: 64 * 1024 });
    return Boolean(String(result.stdout || "").trim());
  } catch {
    return false;
  }
}

export async function detectEnvironment(env = process.env) {
  const [executable, xvfb, cjkFonts, installer] = await Promise.all([
    findChromiumExecutable(env),
    findXvfbExecutable(),
    hasCjkFonts(),
    availableInstaller(process.platform),
  ]);
  const version = await browserVersion(executable);
  const privileged = process.platform !== "linux" || process.getuid?.() === 0;
  const displayReady = process.platform !== "linux" || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY || xvfb);
  return {
    platform: process.platform,
    arch: process.arch,
    browser: {
      installed: Boolean(executable),
      executable: executable || null,
      version: version || null,
    },
    display: {
      ready: displayReady,
      mode: process.platform !== "linux" ? "native" : env.DISPLAY || env.WAYLAND_DISPLAY ? "headed" : xvfb ? "xvfb-headed" : "headless",
      xvfb: xvfb || null,
      cjkFonts,
    },
    installer: installer
      ? { id: installer.id, label: installer.label, available: true, requiresPrivilege: !privileged }
      : { id: null, label: null, available: false, requiresPrivilege: false },
    canInstall: Boolean(installer),
    installMode: privileged ? "direct" : "passwordless-sudo",
  };
}

function run(command, args, timeoutMs = 10 * 60_000) {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const append = (chunk) => {
      output += String(chunk || "");
      if (output.length > 24_000) output = output.slice(-24_000);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, error: "install_timeout", output });
    }, timeoutMs);
    timer.unref?.();
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.once("error", (error) => finish({ ok: false, error: String(error?.code || error?.message || "install_spawn_failed"), output }));
    child.once("close", (code) => finish({ ok: code === 0, code, error: code === 0 ? null : "install_failed", output }));
  });
}

export async function installChromium(env = process.env) {
  if (process.platform !== "linux") return { ok: false, error: "install_unsupported_platform", output: "Install Chromium using the operating system's package manager." };
  const installer = await availableInstaller(process.platform);
  if (!installer) return { ok: false, error: "package_manager_missing", output: "No supported Linux package manager was found." };
  const privileged = process.getuid?.() === 0;
  const command = privileged ? installer.command : "sudo";
  const prefix = privileged ? [] : ["-n", installer.command];
  let output = "";
  if (installer.prepare) {
    const update = await run(command, privileged ? installer.prepare : ["-n", installer.command, ...installer.prepare]);
    output += update.output || "";
    if (!update.ok) {
      return { ok: false, error: privileged ? "install_update_failed" : "install_requires_privilege", output };
    }
  }
  const args = privileged ? installer.args : [...prefix, ...installer.args];
  const result = await run(command, args);
  result.output = `${output}\n${result.output || ""}`.trim();
  if (!result.ok && !privileged) {
    result.error = "install_requires_privilege";
    result.output = `${result.output}\nRun manually: sudo ${installer.label}`.trim();
  }
  return result;
}
