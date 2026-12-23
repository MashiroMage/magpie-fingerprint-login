import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { listMagpieAccounts } from "./accounts.mjs";
import { bindAccountProxy } from "./magpie-config.mjs";
import { magpieCli } from "./magpie-cli.mjs";
import { proxyEnvironment } from "./proxies.mjs";

const URL_RE = /https?:\/\/[^\s"'<>]+/g;
const CODE_RE = /\b(?:(?:confirm|enter)\s+the\s+code\s+|(?:user|one-time)\s+code(?::\s*|\s+))([A-Z0-9][A-Z0-9-]{2,})\b/i;
const RISK_RE = /sign in anyway\?\s*\[y\/N\]/i;
const INPUT_RE = /paste|enter|code|验证码|输入|输入码|user code/i;

function stripPunctuation(value) {
  return value.replace(/[),.;]+$/, "");
}

function isLoopbackUrl(value) {
  try {
    const parsed = new URL(value);
    return /^(localhost|127\.0\.0\.1|::1|0\.0\.0\.0)$/i.test(parsed.hostname.replace(/^\[|\]$/g, ""));
  } catch {
    return false;
  }
}

export function findUrls(line) {
  return [...String(line ?? "").matchAll(URL_RE)].map((match) => stripPunctuation(match[0]));
}

export function findDeviceCode(line) {
  const match = String(line ?? "").match(CODE_RE);
  return match ? match[1].trim() : "";
}

function unwrapShownAccount(raw) {
  const text = String(raw || "").trim();
  const aliased = text.match(/^.+\s+\(([^()]+)\)$/);
  if (aliased && (aliased[1].includes("@") || aliased[1].includes(" · "))) {
    return aliased[1].trim();
  }
  return text;
}

export function parseSignedInUser(logs, provider = "") {
  const list = Array.isArray(logs) ? logs : [];
  const cleanProvider = String(provider || "").trim().toLowerCase().replace(/^plugin:/, "");
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const line = String(list[i] || "").trim();
    if (!line) continue;
    const switchMatch = line.match(/\bmagpie\s+accounts\s+switch\s+([a-z0-9._-]+)\s+(.+)$/i);
    if (switchMatch && (!cleanProvider || switchMatch[1].toLowerCase() === cleanProvider)) {
      return switchMatch[2].trim();
    }
    const renewedMatch = line.match(/^[✓✔]?\s*(.+?)\s+is already listed\b/i);
    if (renewedMatch) return unwrapShownAccount(renewedMatch[1]);
    const signedInAs = line.match(/^[✓✔]?\s*([a-z0-9._-]+)\s+is signed in as\s+(.+)$/i);
    if (signedInAs && (!cleanProvider || signedInAs[1].toLowerCase() === cleanProvider)) {
      return unwrapShownAccount(signedInAs[2]);
    }
    const addedCopilot = line.match(/^[✓✔]?\s*added\s+(.+?)\s+·\s+with the other\b/i);
    if (addedCopilot) return unwrapShownAccount(addedCopilot[1]);
  }
  return "";
}

export function commandFor({ provider, mode = "plugin", account = "" }) {
  const id = String(provider || "").trim().toLowerCase().replace(/^plugin:/, "");
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) throw new Error("provider_invalid");
  if (mode === "native") {
    if (id === "workbuddy" || id === "workbuddy-ai") return ["accounts", "signin", id];
    return ["accounts", "add", id];
  }
  const args = ["plugin", "login", id, "--no-open"];
  if (account) args.push("--account", String(account).trim().slice(0, 200));
  return args;
}

function publicSession(session) {
  return {
    id: session.id,
    state: session.state,
    provider: session.provider,
    mode: session.mode,
    browserMode: session.browserMode,
    displayMode: session.browser?.displayMode || (session.browserMode === "local" ? "local" : null),
    account: session.account,
    url: session.url,
    code: session.code,
    waitingForInput: session.waitingForInput,
    riskPrompt: session.riskPrompt,
    proxySynced: session.proxySynced,
    logs: session.logs.slice(-80),
    error: session.error,
    startedAt: session.startedAt,
    finishedAt: session.finishedAt,
    fingerprint: session.browser?.fingerprint || null,
  };
}

export class SigninSessionManager extends EventEmitter {
  constructor({
    env = process.env,
    cli = magpieCli(env),
    browserFactory,
    spawnImpl = spawn,
    listAccountsImpl = listMagpieAccounts,
    syncProxyImpl = bindAccountProxy,
    timeoutMs = 15 * 60_000,
    now = Date.now,
  } = {}) {
    super();
    this.env = env;
    this.cli = cli;
    this.browserFactory = browserFactory;
    this.spawnImpl = spawnImpl;
    this.listAccountsImpl = listAccountsImpl;
    this.syncProxyImpl = syncProxyImpl;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.sessions = new Map();
    this.currentId = null;
  }

  status() {
    const session = this.currentId ? this.sessions.get(this.currentId) : null;
    return session ? publicSession(session) : { state: "idle" };
  }

  get(id) {
    return this.sessions.get(id) || null;
  }

  async start({ provider, mode = "plugin", browserMode = "remote", account = "", proxy = null } = {}) {
    for (const [id, session] of this.sessions) {
      if (["done", "error", "cancelled"].includes(session.state)) {
        session.retireTimer && clearTimeout(session.retireTimer);
        this.sessions.delete(id);
      }
    }
    const existing = this.currentId ? this.sessions.get(this.currentId) : null;
    if (existing && !["done", "error", "cancelled"].includes(existing.state)) {
      const error = new Error("signin_busy");
      error.status = 409;
      throw error;
    }
    const args = commandFor({ provider, mode, account });
    const normalizedProvider = String(provider).trim().toLowerCase().replace(/^plugin:/, "");
    // Capture existing accounts in the background so sign-in launch never stalls on quota probes.
    const beforeUsersPromise = Promise.resolve()
      .then(() => this.listAccountsImpl(this.env, { force: true }))
      .then((list) => ({
        ok: Array.isArray(list),
        users: new Set(
          (Array.isArray(list) ? list : [])
            .filter((item) => item.provider === normalizedProvider)
            .map((item) => item.user.toLowerCase()),
        ),
      }))
      .catch(() => ({ ok: false, users: new Set() }));

    const id = `${this.now()}-${Math.random().toString(16).slice(2)}`;
    const session = {
      id,
      provider: normalizedProvider,
      mode,
      browserMode: browserMode === "local" ? "local" : "remote",
      account: String(account || "").trim(),
      proxy,
      beforeUsersPromise,
      proxySynced: null,
      state: "starting",
      url: "",
      code: "",
      waitingForInput: false,
      riskPrompt: false,
      logs: [],
      error: "",
      startedAt: this.now(),
      finishedAt: 0,
      child: null,
      browser: null,
      launchedForUrl: "",
      timer: null,
      pending: "",
    };
    this.sessions.set(id, session);
    this.currentId = id;
    try {
      session.child = this.spawnImpl(this.cli, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: proxyEnvironment(proxy, this.env),
      });
    } catch (error) {
      this.fail(session, String(error?.message || error));
      throw error;
    }
    session.child.stdin?.on?.("error", () => {});
    const read = (chunk) => this.readChunk(session, String(chunk ?? ""));
    session.child.stdout?.setEncoding?.("utf8");
    session.child.stderr?.setEncoding?.("utf8");
    session.child.stdout?.on?.("data", read);
    session.child.stderr?.on?.("data", read);
    session.child.on?.("error", (error) => this.fail(session, String(error?.message || error)));
    session.child.on?.("close", (code) => { void this.finished(session, code); });
    session.timer = setTimeout(() => this.fail(session, "The sign-in timed out."), this.timeoutMs);
    session.timer.unref?.();
    this.emit("change");
    return publicSession(session);
  }

  readChunk(session, chunk) {
    session.pending += chunk;
    const lines = session.pending.split(/\r?\n/);
    session.pending = lines.pop() || "";
    for (const line of lines) this.readLine(session, line);
    if (session.pending && (RISK_RE.test(session.pending) || INPUT_RE.test(session.pending))) {
      const line = session.pending;
      session.pending = "";
      this.readLine(session, line);
    }
  }

  readLine(session, line) {
    const text = String(line || "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").trim();
    if (!text) return;
    session.logs.push(text.slice(0, 600));
    if (session.logs.length > 200) session.logs.shift();
    if (RISK_RE.test(text)) {
      session.riskPrompt = true;
      if (session.child?.stdin?.writable) {
        session.child.stdin.write("y\n");
        session.riskPrompt = false;
      }
    }
    if (INPUT_RE.test(text)) session.waitingForInput = true;
    const deviceCode = findDeviceCode(text);
    if (deviceCode && !session.code) session.code = deviceCode;
    const url = findUrls(text).find((value) => /^https?:\/\//i.test(value) && !isLoopbackUrl(value));
    if (url && !session.url) {
      session.url = url;
      if (session.browserMode === "local") {
        session.state = "waiting";
        session.waitingForInput = true;
      } else {
        session.state = "browser";
        session.waitingForInput = false;
        void this.launchBrowser(session, url);
      }
    }
    this.emit("change");
  }

  async launchBrowser(session, url) {
    if (session.launchedForUrl === url || !this.browserFactory || session.browserMode === "local") return;
    session.launchedForUrl = url;
    try {
      session.browser = await this.browserFactory({
        url,
        proxy: session.proxy,
        onCallback: (callbackUrl) => this.submit(session.id, callbackUrl),
      });
      this.emit("change");
    } catch (error) {
      this.fail(session, String(error?.message || error));
    }
  }

  async submit(id, text) {
    const session = this.get(id);
    if (!session || ["done", "error", "cancelled"].includes(session.state)) throw new Error("signin_not_waiting");
    const value = String(text ?? "").trim();
    if (!value) throw new Error("input_empty");
    if (!session.child?.stdin?.writable) throw new Error("signin_process_closed");
    session.child.stdin.write(`${value}\n`);
    session.waitingForInput = false;
    session.riskPrompt = false;
    session.state = session.browser ? "browser" : "waiting";
    this.emit("change");
    return publicSession(session);
  }

  async browserAction(id, action, value) {
    const session = this.get(id);
    if (!session?.browser) throw new Error("browser_not_ready");
    if (action === "click") {
      const [x, y] = Array.isArray(value) ? value : [];
      await session.browser.click(x, y);
    } else if (action === "type") {
      await session.browser.type(value);
    } else if (action === "key") {
      await session.browser.press(value);
    } else if (action === "scroll") {
      const [dx, dy] = Array.isArray(value) ? value : [0, Number(value) || 0];
      await session.browser.scroll(dx, dy);
    } else if (action === "reload") {
      await session.browser.reload();
    } else if (action === "back") {
      await session.browser.back();
    } else if (action === "clear") {
      await session.browser.clear();
    } else {
      throw new Error("browser_action_invalid");
    }
    this.emit("change");
    return publicSession(session);
  }

  async snapshot(id) {
    const session = this.get(id);
    if (!session?.browser) return null;
    return session.browser.snapshot();
  }

  async cancel(id) {
    const session = this.get(id);
    if (!session) return { state: "idle" };
    this.stopChild(session);
    session.child = null;
    await session.browser?.close?.();
    session.browser = null;
    if (!["done", "error"].includes(session.state)) {
      session.state = "cancelled";
      session.finishedAt = this.now();
    }
    session.timer && clearTimeout(session.timer);
    session.timer = null;
    this.retire(session);
    this.emit("change");
    return publicSession(session);
  }

  fail(session, message) {
    if (!session || ["done", "error", "cancelled"].includes(session.state)) return;
    session.state = "error";
    session.error = String(message).slice(0, 500);
    session.finishedAt = this.now();
    session.timer && clearTimeout(session.timer);
    session.timer = null;
    this.stopChild(session);
    session.child = null;
    void session.browser?.close?.();
    session.browser = null;
    this.retire(session);
    this.emit("change");
  }

  async syncCompletedProxy(session) {
    if (!this.syncProxyImpl) return;
    let targetUser = session.account || parseSignedInUser(session.logs, session.provider);
    if (!targetUser) {
      const [before, afterAccounts] = await Promise.all([
        session.beforeUsersPromise || Promise.resolve({ ok: false, users: new Set() }),
        this.listAccountsImpl(this.env, { force: true }).catch(() => []),
      ]);
      const sameProvider = afterAccounts.filter((item) => item.provider === session.provider);
      const added = before.users.size > 0
        ? sameProvider.find((item) => !before.users.has(item.user.toLowerCase()))
        : null;
      targetUser = added?.user || (sameProvider.length === 1 ? sameProvider[0].user : "");
    }
    if (!targetUser) {
      session.logs.push("[proxy-sync] Skipped: could not determine signed-in account name");
      return;
    }
    const result = await this.syncProxyImpl({
      env: this.env,
      provider: session.provider,
      user: targetUser,
      proxy: session.proxy,
    }).catch((error) => ({ synced: false, reason: String(error?.message || error) }));
    session.proxySynced = result;
    if (result?.synced) {
      session.logs.push(`[proxy-sync] Bound ${targetUser} -> ${result.proxy} in Magpie providers.json`);
    } else if (result?.reason) {
      session.logs.push(`[proxy-sync] Failed (${result.reason}) for ${targetUser}`);
    }
  }

  async finished(session, code) {
    if (session.pending) {
      this.readLine(session, session.pending);
      session.pending = "";
    }
    if (["error", "cancelled"].includes(session.state)) return;
    session.timer && clearTimeout(session.timer);
    session.timer = null;
    void session.browser?.close?.();
    session.browser = null;
    session.child = null;
    if (code === 0) {
      await this.syncCompletedProxy(session);
    }
    if (["error", "cancelled"].includes(session.state)) return;
    session.state = code === 0 ? "done" : "error";
    if (code !== 0) session.error = `magpie exited with code ${code}`;
    session.finishedAt = this.now();
    this.retire(session);
    this.emit("change");
  }

  retire(session) {
    if (session.retireTimer) return;
    session.retireTimer = setTimeout(() => {
      if (this.sessions.get(session.id) === session && this.currentId === session.id) {
        this.sessions.delete(session.id);
        this.currentId = null;
        this.emit("change");
      }
    }, 60_000);
    session.retireTimer.unref?.();
  }

  stopChild(session) {
    try { session.child?.kill?.(); } catch {}
  }

  async close() {
    for (const session of this.sessions.values()) {
      this.stopChild(session);
      await session.browser?.close?.();
      session.browser = null;
      session.timer && clearTimeout(session.timer);
      session.retireTimer && clearTimeout(session.retireTimer);
    }
    this.sessions.clear();
    this.currentId = null;
  }
}
