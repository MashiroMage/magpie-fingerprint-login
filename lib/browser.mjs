import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { createFingerprint } from "./fingerprint.mjs";
import { needsSocksTunnel, openSocksTunnel } from "./socks-tunnel.mjs";
import { ensureDataRoot, removeSessionDir, sessionRoot } from "./paths.mjs";
import { LOOPBACK_BYPASS, testProxy, toPlaywrightProxy } from "./proxies.mjs";
import { startVirtualDisplay } from "./xvfb.mjs";

const execFileAsync = promisify(execFile);

async function usable(file) {
  if (!file) return false;
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function commandPath(command) {
  try {
    const result = await execFileAsync(process.platform === "win32" ? "where.exe" : "which", [command], { windowsHide: true });
    return String(result.stdout || "").split(/\r?\n/).map((line) => line.trim()).find(Boolean) || null;
  } catch {
    return null;
  }
}

export async function findChromiumExecutable(env = process.env) {
  const configured = [env.MAGPIE_FINGERPRINT_CHROMIUM, env.CHROME_PATH, env.CHROMIUM_PATH].find(Boolean);
  if (await usable(configured)) return configured;
  let playwrightPath = "";
  try { playwrightPath = chromium.executablePath(); } catch {}
  if (await usable(playwrightPath)) return playwrightPath;
  const candidates = process.platform === "win32"
    ? [
        join(env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
        ...[env.PROGRAMFILES, env.ProgramW6432, "C:\\Program Files"]
          .filter(Boolean)
          .map((dir) => join(dir, "Google", "Chrome", "Application", "chrome.exe")),
        ...[env["PROGRAMFILES(X86)"], "C:\\Program Files (x86)"]
          .filter(Boolean)
          .map((dir) => join(dir, "Google", "Chrome", "Application", "chrome.exe")),
      ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"];
  for (const candidate of candidates) if (await usable(candidate)) return candidate;
  for (const command of ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome"]) {
    const candidate = await commandPath(command);
    if (await usable(candidate)) return candidate;
  }
  return null;
}

function callbackMatch(candidate, authUrl) {
  if (typeof candidate !== "string" || candidate.length > 8192) return false;
  let url;
  try { url = new URL(candidate); } catch { return false; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
  if (!url.searchParams.has("code") && !url.searchParams.has("state") && !url.searchParams.has("error")) return false;
  if (/^(localhost|127\.0\.0\.1|::1)$/i.test(url.hostname.replace(/^\[|\]$/g, ""))) return true;
  if (!authUrl) return false;
  try {
    const redirect = new URL(new URL(authUrl).searchParams.get("redirect_uri") || "");
    return redirect.origin === url.origin && redirect.pathname === url.pathname;
  } catch {
    return false;
  }
}

export class LoginBrowser {
  constructor({ context, page, profileDir, fingerprint, displayMode, virtualDisplay = null, proxyBridge = null, onCallback }) {
    this.context = context;
    this.page = page;
    this.profileDir = profileDir;
    this.fingerprint = fingerprint;
    this.displayMode = displayMode;
    this.virtualDisplay = virtualDisplay;
    this.proxyBridge = proxyBridge;
    this.onCallback = onCallback;
    this.closed = false;
    this.callbackUrls = new Set();
    this.attachedPages = new WeakSet();
    this.context.on("page", (newPage) => {
      this.attach(newPage);
      this.page = newPage;
      void newPage.bringToFront().catch(() => {});
      newPage.once("close", () => {
        if (this.page === newPage) {
          const openPages = this.context.pages().filter((candidate) => !candidate.isClosed());
          this.page = openPages[openPages.length - 1] || null;
          void this.page?.bringToFront?.().catch(() => {});
        }
      });
    });
    this.attach(page);
  }

  attach(page) {
    if (!page || this.attachedPages.has(page)) return;
    this.attachedPages.add(page);
    const isLoopback = (raw) => {
      try {
        return /^(localhost|127\.0\.0\.1|::1)$/i.test(new URL(raw).hostname.replace(/^\[|\]$/g, ""));
      } catch {
        return false;
      }
    };
    const notify = (raw) => {
      if (!callbackMatch(raw, this.authUrl) || this.callbackUrls.has(raw)) return;
      this.callbackUrls.add(raw);
      void Promise.resolve(this.onCallback?.(raw)).catch(() => {});
    };
    // Loopback callbacks reach magpie's local callback server directly; fall
    // back to stdin submission if the loopback navigation fails or returns an error status.
    page.on("requestfailed", (request) => {
      const raw = request.url();
      if (isLoopback(raw)) notify(raw);
    });
    page.on("response", (response) => {
      const raw = response.url();
      if (isLoopback(raw) && response.status() >= 400) notify(raw);
    });
    page.on("framenavigated", (frame) => {
      const raw = frame.url();
      if (!isLoopback(raw)) notify(raw);
    });
    page.on("request", (request) => {
      const raw = request.url();
      if (!isLoopback(raw)) notify(raw);
    });
  }

  async open(url) {
    this.authUrl = url;
    try {
      await this.page.bringToFront().catch(() => {});
      await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    } catch (error) {
      this.navigationWarning = String(error?.message || error).slice(0, 260);
    }
  }

  async pageState() {
    if (this.closed || !this.page) return { focused: null, viewport: null };
    try {
      return await this.page.evaluate(() => {
        const viewport = window.innerWidth > 0 && window.innerHeight > 0
          ? { width: window.innerWidth, height: window.innerHeight }
          : null;
        let el = document.activeElement;
        while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
        if (!el || el === document.body || el === document.documentElement) return { focused: null, viewport };
        const tag = String(el.tagName || "").toLowerCase();
        const type = tag === "input" ? String(el.getAttribute("type") || "text").toLowerCase() : "";
        const editable = tag === "textarea" || Boolean(el.isContentEditable) || (tag === "input" && !["button", "submit", "checkbox", "radio", "hidden", "file"].includes(type));
        const placeholder = String(el.getAttribute("placeholder") || el.getAttribute("aria-label") || el.getAttribute("name") || "").trim().slice(0, 60);
        return { focused: { tag, type, editable, placeholder }, viewport };
      });
    } catch {
      return { focused: null, viewport: null };
    }
  }

  async snapshot() {
    if (this.closed || !this.page) return { open: false };
    let screenshot = "";
    try {
      screenshot = (await this.page.screenshot({ type: "jpeg", quality: 78, timeout: 5000 })).toString("base64");
    } catch {
      // Browser may be navigating between pages.
    }
    const state = await this.pageState();
    return {
      open: true,
      url: this.page.url(),
      title: await this.page.title().catch(() => ""),
      viewport: this.page.viewportSize() || state.viewport || this.fingerprint.viewport,
      focused: state.focused,
      screenshot,
      fingerprint: this.fingerprint,
      displayMode: this.displayMode,
      warning: this.navigationWarning || null,
    };
  }

  async click(x, y) {
    const targetX = Number(x);
    const targetY = Number(y);
    if (!Number.isFinite(targetX) || !Number.isFinite(targetY)) return;
    await this.page.bringToFront().catch(() => {});
    await this.page.mouse.move(targetX, targetY, { steps: 3 });
    await this.page.mouse.click(targetX, targetY);
    // On bare Xvfb without a window manager, reinforce DOM focus if an editable element sits under the click point.
    await this.page.evaluate(({ cx, cy }) => {
      let el = document.elementFromPoint(cx, cy);
      while (el?.shadowRoot) {
        const inner = el.shadowRoot.elementFromPoint?.(cx, cy);
        if (!inner || inner === el) break;
        el = inner;
      }
      if (!el) return;
      if (el.tagName === "LABEL" && el.control) el = el.control;
      const editable = el.closest?.('input, textarea, [contenteditable="true"], [contenteditable=""]');
      if (editable && typeof editable.focus === "function") {
        editable.focus({ preventScroll: true });
      }
    }, { cx: targetX, cy: targetY }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 110));
  }

  async scroll(dx, dy) {
    await this.page.bringToFront().catch(() => {});
    await this.page.mouse.wheel(Number(dx) || 0, Number(dy) || 0);
    await new Promise((resolve) => setTimeout(resolve, 80));
  }

  async reload() {
    try {
      await this.page.bringToFront().catch(() => {});
      await this.page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
      this.navigationWarning = null;
    } catch (error) {
      this.navigationWarning = String(error?.message || error).slice(0, 260);
    }
  }

  async back() {
    try {
      await this.page.bringToFront().catch(() => {});
      await this.page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 });
      this.navigationWarning = null;
    } catch (error) {
      this.navigationWarning = String(error?.message || error).slice(0, 260);
    }
  }

  async type(text) {
    const value = String(text ?? "");
    if (!value) return;
    await this.page.bringToFront().catch(() => {});
    await this.page.keyboard.insertText(value);
    await new Promise((resolve) => setTimeout(resolve, 70));
  }

  async press(key) {
    await this.page.bringToFront().catch(() => {});
    await this.page.keyboard.press(String(key ?? "Enter"));
    await new Promise((resolve) => setTimeout(resolve, 90));
  }

  async clear() {
    await this.page.bringToFront().catch(() => {});
    await this.page.keyboard.press("Control+a");
    await this.page.keyboard.press("Backspace");
    await new Promise((resolve) => setTimeout(resolve, 70));
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.context.close().catch(() => {});
    await this.proxyBridge?.close?.().catch(() => {});
    await this.virtualDisplay?.close?.().catch(() => {});
    await removeSessionDir(this.profileDir);
  }
}

export async function launchLoginBrowser({ env = process.env, url, proxy = null, onCallback } = {}) {
  const executablePath = await findChromiumExecutable(env);
  if (!executablePath) {
    const error = new Error("Chromium is not installed. Install Chromium on the gateway or set MAGPIE_FINGERPRINT_CHROMIUM.");
    error.code = "browser_missing";
    throw error;
  }

  let geo = proxy?.lastTest?.timezone || proxy?.lastTest?.country ? proxy.lastTest : null;
  if (proxy && !geo) {
    geo = await testProxy(proxy, { probeGeo: true, geoTimeoutMs: 3000 }).catch(() => null);
  }

  const root = await ensureDataRoot(env);
  const profileDir = join(sessionRoot(root), `${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const fingerprint = createFingerprint(undefined, {
    timezone: geo?.timezone || "",
    country: geo?.country || "",
  });

  let virtualDisplay = null;
  let proxyBridge = null;
  try {
    let headless = true;
    let displayMode = "headless";
    const launchEnv = { ...env };
    const screen = fingerprint.screen || { width: 1920, height: 1080 };
    const winPos = fingerprint.windowPosition || { x: 64, y: 36 };

    if (process.platform === "linux" && env.MAGPIE_FINGERPRINT_FORCE_HEADLESS !== "1") {
      virtualDisplay = await startVirtualDisplay({
        width: screen.width,
        height: screen.height,
        env: launchEnv,
      });
      if (virtualDisplay?.display) {
        launchEnv.DISPLAY = virtualDisplay.display;
        headless = false;
        displayMode = virtualDisplay.managed ? "xvfb-headed" : "headed";
      }
    }

    let playwrightProxy = toPlaywrightProxy(proxy);
    if (needsSocksTunnel(proxy)) {
      proxyBridge = await openSocksTunnel(proxy);
      playwrightProxy = { server: proxyBridge.url, bypass: LOOPBACK_BYPASS };
    }

    const args = [
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      `--lang=${fingerprint.locale}`,
      `--window-position=${winPos.x},${winPos.y}`,
      `--window-size=${fingerprint.viewport.width},${fingerprint.viewport.height + 120}`,
    ];
    if (process.platform === "linux" && (process.getuid?.() === 0 || env.MAGPIE_FINGERPRINT_NO_SANDBOX === "1")) {
      args.push("--no-sandbox");
    }

    const contextOptions = {
      executablePath,
      headless,
      env: launchEnv,
      colorScheme: "light",
      locale: fingerprint.locale,
      timezoneId: fingerprint.timezone,
      ...(playwrightProxy ? { proxy: playwrightProxy } : {}),
      args,
    };
    if (headless) {
      contextOptions.screen = screen;
      contextOptions.viewport = fingerprint.viewport;
      contextOptions.deviceScaleFactor = 1;
    } else {
      // In headed/Xvfb mode, avoid CDP device emulation override so window.screen
      // reports the real 1920x1080 display while --window-size keeps the viewport readable.
      contextOptions.viewport = null;
    }

    const context = await chromium.launchPersistentContext(profileDir, contextOptions);
    const page = context.pages()[0] || await context.newPage();
    const browser = new LoginBrowser({
      context,
      page,
      profileDir,
      fingerprint,
      displayMode,
      virtualDisplay,
      proxyBridge,
      onCallback,
    });
    await browser.open(url);
    return browser;
  } catch (error) {
    await proxyBridge?.close?.().catch(() => {});
    await virtualDisplay?.close?.().catch(() => {});
    await removeSessionDir(profileDir);
    throw error;
  }
}
