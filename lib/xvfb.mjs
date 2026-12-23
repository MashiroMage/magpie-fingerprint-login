import { spawn, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function findXvfbExecutable() {
  if (process.platform !== "linux") return null;
  if (existsSync("/usr/bin/Xvfb")) return "/usr/bin/Xvfb";
  try {
    const result = await execFileAsync("which", ["Xvfb"], { timeout: 3000 });
    return String(result.stdout || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null;
  } catch {
    return null;
  }
}

function pickFreeDisplay() {
  for (let num = 99; num < 199; num += 1) {
    if (!existsSync(`/tmp/.X11-unix/X${num}`) && !existsSync(`/tmp/.X${num}-lock`)) {
      return num;
    }
  }
  return 100 + Math.floor(Math.random() * 80);
}

async function waitForDisplaySocket(num, child, timeoutMs = 4000) {
  const socketPath = `/tmp/.X11-unix/X${num}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return false;
    if (existsSync(socketPath)) return true;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  return existsSync(socketPath);
}

export async function startVirtualDisplay({ width = 1920, height = 1080, env = process.env } = {}) {
  if (process.platform === "linux") {
    if (env.DISPLAY || env.WAYLAND_DISPLAY) {
      return {
        display: env.DISPLAY || env.WAYLAND_DISPLAY,
        managed: false,
        close: async () => {},
      };
    }
  } else {
    return null;
  }
  const executable = await findXvfbExecutable();
  if (!executable) return null;

  const num = pickFreeDisplay();
  const display = `:${num}`;
  const screenW = Math.max(1280, Math.min(3840, Math.round(Number(width) || 1920)));
  const screenH = Math.max(720, Math.min(2160, Math.round(Number(height) || 1080)));
  const child = spawn(executable, [display, "-screen", "0", `${screenW}x${screenH}x24`, "-dpi", "96", "-ac", "-nolisten", "tcp"], {
    stdio: "ignore",
    env,
  });
  child.unref?.();

  const ready = await waitForDisplaySocket(num, child);
  if (!ready) {
    try { child.kill("SIGTERM"); } catch {}
    return null;
  }

  let closed = false;
  return {
    display,
    managed: true,
    close: async () => {
      if (closed) return;
      closed = true;
      if (child.exitCode !== null) return;
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(forceTimer);
          resolve();
        };
        child.once("exit", done);
        const forceTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
          done();
        }, 800);
        forceTimer.unref?.();
        try { child.kill("SIGTERM"); } catch { done(); }
      });
    },
  };
}
