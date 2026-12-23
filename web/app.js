const token = document.querySelector('meta[name="fp-token"]')?.content || "";
const params = new URLSearchParams(location.search);
let chinese = String(params.get("lang") || navigator.language || "en").toLowerCase().startsWith("zh");
const t = (zh, en) => (chinese ? zh : en);
document.documentElement.lang = chinese ? "zh-CN" : "en";
document.title = t("指纹登录 · Fingerprint Login", "Fingerprint Login");

const $ = (id) => document.getElementById(id);
const api = async (path, options = {}) => {
  const relativePath = String(path).replace(/^\/+/, "");
  const response = await fetch(relativePath, {
    ...options,
    headers: { "content-type": "application/json", "x-fingerprint-login-token": token, ...(options.headers || {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok === false) throw new Error(body.message || body.error || `HTTP ${response.status}`);
  return body;
};
const json = (value) => ({ method: "POST", body: JSON.stringify(value) });
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));

let currentSession = null;
let lastEnvironment = null;
let lastFingerprint = null;
let lastShotViewport = null;
let lastActionShotAt = 0;
let screenshotTimer = null;
let screenshotPending = false;
let hasLiveFrame = false;
let environmentTimer = null;
let toastTimer = null;
let wheelTimer = null;
let pendingWheelY = 0;
let lastState = "";
let accounts = [];
let providers = [];
let loginStarting = false;
let manualCliOpen = false;
let clearedLogSessionId = "";
let clearedLogCount = 0;
let clearedError = false;
let launchStartedAt = 0;
let launchElapsedTimer = null;
let actionChain = Promise.resolve();

function toast(message, error = false) {
  const node = $("toast");
  node.textContent = message;
  node.className = `toast show${error ? " error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.className = "toast"; }, 3500);
}

async function copyText(text, okMsg, fallbackNode) {
  if (!text) return;
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {}
  if (!copied) {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.focus();
      area.select();
      copied = document.execCommand("copy");
      area.remove();
    } catch {}
  }
  if (copied) {
    toast(okMsg);
  } else if (fallbackNode) {
    $("cli-toolbar").hidden = false;
    fallbackNode.value = text;
    fallbackNode.focus();
    fallbackNode.select();
    toast(t("当前沙盒禁止自动剪贴板，已选中内容请按 Ctrl+C 复制", "Clipboard blocked—press Ctrl+C to copy."), true);
  }
}

function compactUrl(rawUrl) {
  if (!rawUrl) return "about:blank";
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
    const query = parsed.search ? "?…" : "";
    return `${parsed.host}${path}${query}`;
  } catch {
    return String(rawUrl).slice(0, 96);
  }
}

function selectedProviderEntry() {
  const id = $("provider")?.value || "";
  return providers.find((item) => item.id === id) || null;
}

function syncStartButtonState() {
  const button = $("start-login");
  if (!button) return;
  const state = currentSession?.state || "idle";
  const localMode = $("browser-mode")?.value === "local";
  const active = ["starting", "waiting", "browser"].includes(state);
  const envBlocked = !localMode && button.dataset.environmentReady === "false";
  const busy = loginStarting || active;
  button.disabled = busy || envBlocked;
  button.classList.toggle("busy", busy);
  button.textContent = loginStarting
    ? t("启动中…", "Starting…")
    : active
      ? (currentSession?.browserMode === "local" ? t("等待回调…", "Waiting…") : t("登录中…", "Signing in…"))
      : t("开始登录", "Start sign-in");
}

function setBrowserControlsEnabled(enabled) {
  for (const id of ["browser-back", "browser-reload", "browser-scroll-up", "browser-scroll-down", "browser-clear", "send-text"]) {
    if ($(id)) $(id).disabled = !enabled;
  }
  if ($("copy-login-url")) $("copy-login-url").disabled = !currentSession?.url;
  document.querySelectorAll("[data-key]").forEach((button) => { button.disabled = !enabled; });
  if ($("browser-text")) $("browser-text").disabled = !enabled;
}

function updateFocusBadge(focused) {
  const badge = $("focus-badge");
  if (!badge) return;
  if (!hasLiveFrame || !currentSession || currentSession.state !== "browser") {
    badge.hidden = true;
    return;
  }
  badge.hidden = false;
  if (!focused) {
    badge.className = "focus-badge";
    badge.textContent = t("未聚焦", "No focus");
    badge.title = "";
    return;
  }
  if (focused.editable) {
    const label = focused.placeholder
      || (focused.type === "password" ? t("密码框", "Password") : focused.type === "email" ? t("邮箱框", "Email") : t("输入框", "Input"));
    badge.className = "focus-badge editable";
    badge.textContent = label;
    badge.title = label;
    return;
  }
  badge.className = "focus-badge";
  badge.textContent = focused.tag;
  badge.title = focused.placeholder || focused.tag;
}

function applyScreenshot(shot) {
  if (!shot?.screenshot) return;
  if (shot.viewport?.width && shot.viewport?.height) lastShotViewport = shot.viewport;
  stopLaunchTicker();
  const frame = $("browser-frame");
  const empty = $("screen-empty");
  frame.src = `data:image/jpeg;base64,${shot.screenshot}`;
  frame.alt = shot.title || t("远程登录浏览器", "Remote browser");
  frame.hidden = false;
  if (empty) empty.hidden = true;
  hasLiveFrame = true;

  const address = $("browser-address");
  const displayUrl = shot.url && !shot.url.startsWith("chrome-error://") ? shot.url : (currentSession?.url || shot.url || "");
  address.textContent = shot.title && !shot.url?.startsWith("chrome-error://")
    ? `${shot.title} · ${compactUrl(displayUrl)}`
    : compactUrl(displayUrl);
  address.title = displayUrl;
  updateFocusBadge(shot.focused || null);
}

function applyTranslations() {
  const values = {
    "app-title": ["指纹登录", "Fingerprint Login"],
    "service-ready": ["就绪", "Ready"],
    "tab-login": ["登录", "Sign-in"],
    "tab-proxies": ["代理", "Proxies"],
    "tab-about": ["环境", "Runtime"],
    "environment-alert-title": ["浏览器环境未就绪", "Browser environment not ready"],
    "install-environment-inline": ["一键安装", "Install"],
    "start-title": ["会话登录", "Sign-in session"],
    "start-copy": ["使用独立临时配置登录，完成后自动绑定账号代理。", "Isolated disposable profile; binds proxy to account on completion."],
    "provider-label": ["供应商", "Provider"],
    "account-label": ["已有账号（可选）", "Account (optional)"],
    "account-new": ["新账号 / 自动识别", "New / auto-detect"],
    "browser-mode-label": ["浏览器模式", "Browser mode"],
    "proxy-label": ["代理出口", "Proxy exit"],
    direct: ["直连", "Direct"],
    "start-login": ["开始登录", "Start sign-in"],
    "cancel-login": ["取消", "Cancel"],
    "logs-title": ["运行日志", "Session log"],
    "log-preview": ["空闲", "Idle"],
    "clear-log": ["清空", "Clear"],
    logs: ["等待启动登录会话…", "Waiting to start a session…"],
    "copy-login-url": ["复制链接", "Copy URL"],
    "browser-expand": [$("browser-card")?.classList.contains("expanded") ? "还原" : "放大", $("browser-card")?.classList.contains("expanded") ? "Restore" : "Expand"],
    "browser-clear": ["清空", "Clear"],
    "focus-badge": ["未聚焦", "No focus"],
    "toggle-cli": ["回调", "Callback"],
    "device-code-label": ["设备验证码", "Device code"],
    "copy-device-code": ["复制验证码", "Copy code"],
    "screen-wait": ["准备就绪", "Ready to sign in"],
    "screen-help": ["启动后可在画面中直接点击与键入；点击右上「放大」可大屏操作。", "Start a session to click and type directly here, or click Expand for full-screen control."],
    "send-text": ["发送", "Send"],
    "cli-input-label": ["手动提交回调地址或验证码", "Manual callback URL or verification code"],
    "send-cli-input": ["提交", "Submit"],
    "proxy-title": ["代理列表", "Proxy pool"],
    "proxy-copy": ["以 0600 权限本地保存；测速时自动探测出口地区与时区。", "Stored locally (0600); speed tests detect exit region and timezone."],
    "refresh-proxies": ["刷新", "Refresh"],
    "proxy-mode-single": ["单个添加", "Add proxy"],
    "proxy-mode-bulk": ["批量导入", "Bulk import"],
    "proxy-name-label": ["名称", "Name"],
    "proxy-type-label": ["协议", "Protocol"],
    "proxy-host-label": ["主机", "Host"],
    "proxy-port-label": ["端口", "Port"],
    "proxy-user-label": ["用户名（可选）", "Username (optional)"],
    "proxy-password-label": ["密码（可选）", "Password (optional)"],
    "save-proxy": ["保存代理", "Save proxy"],
    "bulk-type-label": ["默认协议（未指定前缀时）", "Default protocol (when omitted)"],
    "bulk-copy": ["每行一条，支持 host:port 或完整协议地址，# 开头为注释。", "One entry per line (host:port or full URL; # lines ignored)."],
    "bulk-import": ["导入代理", "Import proxies"],
    "proxy-note": ["含鉴权的 SOCKS5 会通过本地回环隧道转发，凭据不会写入日志。", "Authenticated SOCKS5 proxies tunnel over localhost; credentials never enter logs."],
    "environment-title": ["运行环境", "Gateway runtime"],
    "environment-copy": ["检测 Chromium、Xvfb 虚拟显示与中文字体状态。", "Checks Chromium, Xvfb virtual display, and CJK font availability."],
    "environment-badge": ["检测中", "Checking"],
    "environment-summary": ["正在检测运行环境…", "Checking environment…"],
    "detect-environment": ["重新检测", "Re-check"],
    "install-environment": ["一键安装缺失项", "Install missing"],
  };
  for (const [id, [zh, en]] of Object.entries(values)) {
    const node = $(id);
    if (node) node.textContent = t(zh, en);
  }
  const placeholders = {
    "proxy-name": ["例如 节点 A", "e.g. Node A"],
    "proxy-host": ["proxy.example.com", "proxy.example.com"],
    "proxy-port": ["8080", "8080"],
    "browser-text": ["点击画面直接输入，或在此发送文本", "Click screen to type directly, or send text here"],
    "cli-input": ["粘贴完整回调地址（如 http://localhost:PORT/callback?...）或验证码", "Paste full callback URL or verification code"],
    "proxy-bulk": ["198.51.100.10:8080\nhttp://proxy.example.com:8080\nsocks5://user:pass@203.0.113.20:1080", "198.51.100.10:8080\nhttp://proxy.example.com:8080\nsocks5://user:pass@203.0.113.20:1080"],
  };
  for (const [id, [zh, en]] of Object.entries(placeholders)) if ($(id)) $(id).placeholder = t(zh, en);
  const titles = {
    "refresh-accounts": ["刷新账号", "Refresh accounts"],
    "browser-back": ["后退", "Back"],
    "browser-reload": ["刷新", "Reload"],
    "browser-scroll-up": ["上滚", "Scroll up"],
    "browser-scroll-down": ["下滚", "Scroll down"],
    "browser-clear": ["全选清空", "Clear focused input"],
  };
  for (const [id, [zh, en]] of Object.entries(titles)) if ($(id)) $(id).title = t(zh, en);
  const browserMode = $("browser-mode");
  if (browserMode) {
    for (const option of browserMode.options) {
      if (option.value === "remote") option.textContent = t("托管浏览器", "Managed browser");
      if (option.value === "local") option.textContent = t("仅生成链接（本机打开）", "Link only (local browser)");
    }
  }
  if ($("browser-frame") && !hasLiveFrame) $("browser-frame").alt = t("远程登录浏览器", "Remote browser");
  document.documentElement.lang = chinese ? "zh-CN" : "en";
  document.title = t("指纹登录 · Fingerprint Login", "Fingerprint Login");
}

function setLanguage(rawLang) {
  const nextZh = String(rawLang || "en").toLowerCase().startsWith("zh");
  if (nextZh === chinese) return;
  chinese = nextZh;
  applyTranslations();
  const active = Boolean(currentSession?.id && ["starting", "waiting", "browser"].includes(currentSession.state));
  $("service-status").innerHTML = `<span class="dot"></span>${active ? t("登录中", "Active") : t("就绪", "Ready")}`;
  renderAccounts();
  renderAbout();
  renderSession(currentSession || { state: "idle" });
  void loadProviders().catch(() => {});
  void loadProxies();
  void loadEnvironment();
}

window.addEventListener("message", (event) => {
  const msg = event.data;
  if (msg?.magpie === 1 && msg.event === "theme" && typeof msg.data?.lang === "string") {
    setLanguage(msg.data.lang);
  }
});

function setTab(name) {
  document.querySelectorAll(".nav-pill").forEach((button) => button.classList.toggle("active", button.dataset.tab === name));
  document.querySelectorAll(".tab-panel").forEach((panel) => panel.classList.toggle("active", panel.dataset.panel === name));
  if (name === "proxies") void loadProxies();
  if (name === "about") void loadEnvironment();
}

document.querySelectorAll(".nav-pill").forEach((button) => button.addEventListener("click", () => setTab(button.dataset.tab)));

document.querySelectorAll("[data-proxy-mode]").forEach((button) => {
  button.addEventListener("click", () => {
    const mode = button.dataset.proxyMode;
    document.querySelectorAll("[data-proxy-mode]").forEach((b) => b.classList.toggle("active", b === button));
    $("proxy-form").hidden = mode !== "single";
    $("proxy-bulk-form").hidden = mode !== "bulk";
  });
});

function normalizeProviderList(value) {
  const list = Array.isArray(value) ? value : Array.isArray(value?.providers) ? value.providers : [];
  return list
    .map((entry) => {
      const rawId = String(entry?.id || entry?.provider || "").trim().toLowerCase();
      const id = rawId.replace(/^plugin:/, "");
      const name = String(entry?.name || entry?.title || id).trim();
      const mode = rawId.startsWith("plugin:") ? "plugin" : entry?.mode;
      return { id, name, ...(mode ? { mode } : {}) };
    })
    .filter((entry) => /^[a-z0-9][a-z0-9._-]{0,79}$/.test(entry.id));
}

async function loadProviders() {
  const data = await api("/api/providers");
  providers = Array.isArray(data.providers) ? data.providers : [];
  const select = $("provider");
  const current = select.value;
  select.replaceChildren(...providers.map((entry) => {
    const option = document.createElement("option");
    option.value = entry.id;
    const tag = entry.mode === "plugin" ? ` · ${t("插件", "plugin")}` : "";
    option.textContent = entry.name && entry.name.toLowerCase() !== entry.id
      ? `${entry.name} (${entry.id})${tag}`
      : `${entry.name || entry.id}${tag}`;
    return option;
  }));
  if (providers.some((entry) => entry.id === current)) select.value = current;
  else if (providers.length) select.value = providers[0].id;
  renderAccounts();
}

async function bootstrapProviders() {
  try {
    const raw = new URLSearchParams(location.hash.slice(1)).get("providers");
    if (raw) {
      let payload;
      try { payload = JSON.parse(raw); } catch { payload = JSON.parse(decodeURIComponent(raw)); }
      const normalized = normalizeProviderList(payload?.value?.providers || payload?.value || payload);
      if (normalized.length) await api("/api/providers", json({ providers: normalized }));
    }
  } catch {}
  await loadProviders().catch(() => {});
}

async function loadAccounts() {
  try {
    const data = await api("/api/accounts", { method: "GET" });
    accounts = Array.isArray(data.accounts) ? data.accounts : [];
  } catch {
    accounts = [];
  }
  renderAccounts();
}

function updateProxyHint() {
  const help = $("proxy-sync-help");
  if (!help) return;
  const entry = selectedProviderEntry();
  if (entry?.magpieProxy && entry.magpieProxy.toLowerCase() !== "direct") {
    help.textContent = t(
      `Magpie 中 ${entry.name || entry.id} 默认代理为 ${entry.magpieProxy}，换取 Token 时会优先生效；如需跟随此处选择，请在 Magpie 供应商设置中设为直连。`,
      `Magpie's global proxy for ${entry.name || entry.id} is ${entry.magpieProxy}, which overrides token exchange. Set it to direct in Magpie to follow your choice here.`,
    );
    help.style.color = "var(--warn)";
  } else {
    help.textContent = t("登录成功后自动写入 Magpie 账号代理配置。", "Automatically synced to Magpie accountProxies after sign-in.");
    help.style.color = "";
  }
}

function renderAccounts() {
  updateProxyHint();
  const field = $("account-field");
  const select = $("account");
  if (!select || !field) return;
  const entry = selectedProviderEntry();
  const isPlugin = entry?.mode === "plugin";
  field.hidden = !isPlugin;
  if (!isPlugin) {
    select.value = "";
    return;
  }
  const provider = entry?.id || "";
  const current = select.value;
  const list = accounts.filter((account) => account.provider === provider);
  select.replaceChildren(new Option(t("新账号 / 自动识别", "New / auto-detect"), ""), ...list.map((account) => {
    const option = new Option(`${account.label}${account.active ? ` · ${t("当前", "active")}` : ""}`, account.user);
    option.title = account.user;
    return option;
  }));
  select.value = list.some((account) => account.user === current) ? current : "";
}

function renderSummary(session) {
  const container = $("fingerprint-summary");
  if (!container) return;
  const fingerprint = session?.fingerprint || lastFingerprint;
  const chips = [];
  if (session?.displayMode) {
    const modeLabel = {
      "xvfb-headed": "Xvfb",
      headed: t("桌面", "Desktop"),
      headless: t("无头", "Headless"),
      local: t("本机", "Local"),
    }[session.displayMode] || session.displayMode;
    chips.push(`<span class="fp-chip">${escapeHtml(modeLabel)}</span>`);
  }
  if (fingerprint) {
    chips.push(`<span class="fp-chip">${escapeHtml(fingerprint.locale)}</span>`);
    chips.push(`<span class="fp-chip">${escapeHtml(fingerprint.timezone)}</span>`);
    const scr = fingerprint.screen || fingerprint.viewport;
    const vp = fingerprint.viewport;
    const resTip = scr && vp && (scr.width !== vp.width || scr.height !== vp.height)
      ? ` title="${escapeHtml(t(`屏幕 ${scr.width}×${scr.height} · 视口 ${vp.width}×${vp.height}`, `Screen ${scr.width}×${scr.height} · Viewport ${vp.width}×${vp.height}`))}"`
      : "";
    chips.push(`<span class="fp-chip"${resTip}>${escapeHtml(scr.width)}×${escapeHtml(scr.height)}</span>`);
  }
  if (session?.proxySynced?.synced) {
    chips.push(`<span class="fp-chip">${escapeHtml(t(`已绑定: ${session.proxySynced.proxy}`, `Bound: ${session.proxySynced.proxy}`))}</span>`);
  }
  container.hidden = chips.length === 0;
  container.innerHTML = chips.join("");
}

function stopLaunchTicker() {
  if (launchElapsedTimer) {
    clearInterval(launchElapsedTimer);
    launchElapsedTimer = null;
  }
  launchStartedAt = 0;
}

function updateElapsedText() {
  const el = $("launch-elapsed");
  if (!el || !launchStartedAt) return;
  const sec = Math.max(0, Math.floor((Date.now() - launchStartedAt) / 1000));
  el.textContent = t(`已等待 ${sec}s`, `Elapsed ${sec}s`);
}

function startLaunchTicker() {
  if (!launchStartedAt) launchStartedAt = Date.now();
  updateElapsedText();
  if (!launchElapsedTimer) launchElapsedTimer = setInterval(updateElapsedText, 1000);
}

function renderLaunchProgress(stage, localMode) {
  const wrap = $("launch-progress");
  const list = $("launch-steps");
  if (!wrap || !list) return;
  const steps = localMode
    ? [
        t("启动 Magpie 登录会话", "Start Magpie sign-in session"),
        t("生成 OAuth 登录链接", "Generate OAuth sign-in URL"),
      ]
    : [
        t("启动 Magpie 登录会话", "Start Magpie sign-in session"),
        t("拉起隔离浏览器", "Launch isolated browser"),
        t("载入登录页面画面", "Load sign-in page stream"),
      ];
  list.innerHTML = steps.map((label, idx) => {
    const status = idx < stage ? "done" : idx === stage ? "active" : "pending";
    const icon = status === "done" ? "✓" : status === "active" ? "•" : String(idx + 1);
    return `<li class="launch-step ${status}"><span class="step-dot">${icon}</span><span>${escapeHtml(label)}</span></li>`;
  }).join("");
  wrap.hidden = false;
  startLaunchTicker();
}

function showEmptyScreen(mark, title, subtitle, { loading = false, stage = 0, localMode = false } = {}) {
  hasLiveFrame = false;
  lastShotViewport = null;
  const frame = $("browser-frame");
  const empty = $("screen-empty");
  const orb = $("screen-mark");
  const progress = $("launch-progress");
  if (frame) {
    frame.hidden = true;
    frame.removeAttribute("src");
  }
  if (empty) empty.hidden = false;
  if (orb) {
    orb.textContent = mark;
    orb.classList.toggle("spinning", Boolean(loading));
  }
  if ($("screen-wait")) $("screen-wait").textContent = title;
  if ($("screen-help")) $("screen-help").textContent = subtitle;
  if (loading) {
    renderLaunchProgress(stage, localMode);
  } else {
    stopLaunchTicker();
    if (progress) progress.hidden = true;
  }
  updateFocusBadge(null);
}

function renderAbout() {
  const browser = lastEnvironment?.browser;
  const display = lastEnvironment?.display;
  $("status-grid").innerHTML = [
    ["Chromium", browser?.installed ? t("已安装", "Installed") : t("未安装", "Missing")],
    ["Xvfb", display?.xvfb ? t("已就绪（有头模式）", "Ready (headed)") : display?.mode === "headed" || display?.mode === "native" ? t("系统桌面", "Native") : t("未安装（无头）", "Missing (headless)")],
    [t("中文字体", "CJK Fonts"), display?.cjkFonts ? t("已就绪", "Ready") : t("未检测", "Missing")],
  ].map(([label, value]) => `<div class="status-cell"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join("");
}

function renderSession(session) {
  currentSession = session?.id ? session : null;
  const state = session?.state || "idle";
  const active = Boolean(session?.id && ["starting", "waiting", "browser"].includes(state));
  const localMode = session?.browserMode === "local";

  const badge = $("browser-badge");
  badge.textContent = localMode && active ? "LOCAL" : state.toUpperCase();
  badge.className = `state-badge${active ? " active" : state === "done" ? " done" : state === "error" ? " error" : ""}`;

  const codeBar = $("device-code-bar");
  if (codeBar) {
    if (session?.code && active) {
      codeBar.hidden = false;
      $("device-code-value").textContent = session.code;
    } else {
      codeBar.hidden = true;
      $("device-code-value").textContent = "";
    }
  }

  if (!hasLiveFrame) {
    const address = $("browser-address");
    address.textContent = session?.url ? compactUrl(session.url) : "about:blank";
    address.title = session?.url || "";
    if (localMode && active && session?.url) {
      showEmptyScreen(
        "↗",
        t("请在本机浏览器打开链接", "Open link in your browser"),
        t("点击右上「复制链接」在本地完成登录，再将回调地址粘贴到下方提交", "Click Copy URL above, sign in locally, then paste the callback URL below"),
      );
    } else if (localMode && active) {
      showEmptyScreen(
        "⋯",
        t("正在生成登录链接…", "Generating sign-in link…"),
        t("正在等待 Magpie 返回认证地址", "Waiting for Magpie to return the OAuth URL"),
        { loading: true, stage: 1, localMode: true },
      );
    } else if (active && !localMode) {
      const stage = state === "browser" ? 2 : session?.url ? 1 : 0;
      const titles = [
        t("正在启动登录会话…", "Starting sign-in session…"),
        t("正在拉起隔离浏览器…", "Launching isolated browser…"),
        t("浏览器已启动，正在载入页面…", "Browser ready, loading sign-in page…"),
      ];
      const helps = [
        t("正在调用 Magpie 获取认证链接", "Requesting OAuth URL from Magpie"),
        t("首次冷启动浏览器通常需要 3–6 秒", "Cold-starting the browser usually takes ~3–6s"),
        t("正在抓取首帧画面，马上可点击操作", "Capturing first frame, interactive shortly"),
      ];
      showEmptyScreen("◎", titles[stage], helps[stage], { loading: true, stage, localMode: false });
    }
  }

  syncStartButtonState();
  $("cancel-login").hidden = !active;
  $("cancel-login").disabled = !active;
  $("toggle-cli").hidden = !active;
  setBrowserControlsEnabled(active && state === "browser" && !localMode);

  const cliToolbar = $("cli-toolbar");
  if (cliToolbar) {
    cliToolbar.hidden = !(active && (localMode || manualCliOpen));
  }

  if (session?.fingerprint) lastFingerprint = session.fingerprint;
  renderSummary(session);

  const sessionKey = session?.id || "__idle__";
  if (session?.id && session.id !== clearedLogSessionId) {
    clearedLogSessionId = "";
    clearedLogCount = 0;
    clearedError = false;
  }
  const allLogs = Array.isArray(session?.logs) ? session.logs : [];
  const isClearedHere = clearedLogSessionId === sessionKey;
  const visibleLogs = isClearedHere ? allLogs.slice(clearedLogCount) : allLogs;
  const visibleError = session?.error && !(isClearedHere && clearedError) ? session.error : "";

  const preview = $("log-preview");
  const logNode = $("logs");
  if (visibleLogs.length) {
    const nextText = visibleError
      ? `${visibleLogs.join("\n")}\n\n${t("错误", "Error")}: ${visibleError}`
      : visibleLogs.join("\n");
    if (logNode.textContent !== nextText) {
      logNode.textContent = nextText;
      logNode.scrollTop = logNode.scrollHeight;
    }
    if (preview) preview.textContent = visibleError ? t("出错", "Error") : visibleLogs[visibleLogs.length - 1];
  } else if (visibleError) {
    logNode.textContent = `${t("错误", "Error")}: ${visibleError}`;
    if (preview) preview.textContent = t("出错", "Error");
  } else if (isClearedHere) {
    logNode.textContent = t("日志已清空。", "Log cleared.");
    if (preview) preview.textContent = t("已清空", "Cleared");
  } else if (preview) {
    preview.textContent = active ? state.toUpperCase() : t("空闲", "Idle");
  }
  if (state === "error" && lastState !== "error") {
    $("log-drawer").open = true;
  }

  if (["done", "error", "cancelled"].includes(state)) {
    clearInterval(screenshotTimer);
    screenshotTimer = null;
    manualCliOpen = false;
    if ($("browser-card")?.classList.contains("expanded")) setExpanded(false);
    showEmptyScreen(
      state === "done" ? "✓" : "!",
      state === "done" ? t("登录完成", "Signed in") : state === "cancelled" ? t("已取消", "Cancelled") : t("登录失败", "Sign-in failed"),
      state === "done" && session?.proxySynced?.synced
        ? t(`凭据已写入，已绑定代理 ${session.proxySynced.proxy}`, `Saved & bound proxy ${session.proxySynced.proxy}`)
        : state === "error" && session?.error
          ? session.error
          : t("临时环境已自动清理", "Temporary profile cleaned up"),
    );
    if (state === "done" && lastState !== "done") void loadAccounts();
  } else if (state === "idle" && lastState && lastState !== "idle") {
    clearInterval(screenshotTimer);
    screenshotTimer = null;
    manualCliOpen = false;
    showEmptyScreen(
      "✦",
      t("准备就绪", "Ready to sign in"),
      t("启动后可在画面中直接点击与键入；点击右上「放大」可大屏操作。", "Start a session to click and type directly here, or click Expand for full-screen control."),
    );
  }
}

async function pollState() {
  if (document.hidden || loginStarting) return;
  try {
    const data = await api("/api/state");
    const session = data.session;
    const prevState = lastState;
    renderSession(session);
    const active = Boolean(session?.id && ["starting", "waiting", "browser"].includes(session.state));
    $("service-status").innerHTML = `<span class="dot"></span>${active ? t("登录中", "Active") : t("就绪", "Ready")}`;
    if (session?.id && session.browserMode !== "local" && ["starting", "waiting", "browser"].includes(session.state) && !screenshotTimer) {
      screenshotTimer = setInterval(refreshScreenshot, 850);
      void refreshScreenshot();
    }
    if (session?.state === "done" && prevState !== "done") {
      toast(
        session?.proxySynced?.synced
          ? t(`登录成功，已绑定代理 (${session.proxySynced.proxy})`, `Signed in & bound proxy (${session.proxySynced.proxy})`)
          : t("登录成功，凭据已由 Magpie 写入", "Signed in. Credentials written by Magpie."),
      );
    }
    lastState = session?.state || "idle";
  } catch {
    $("service-status").innerHTML = `<span class="dot error"></span>${t("异常", "Error")}`;
  }
}

function showClickRipple(clientX, clientY) {
  const screen = $("browser-screen");
  if (!screen) return;
  const rect = screen.getBoundingClientRect();
  const dot = document.createElement("span");
  dot.className = "click-ripple";
  dot.style.left = `${clientX - rect.left}px`;
  dot.style.top = `${clientY - rect.top}px`;
  screen.appendChild(dot);
  setTimeout(() => dot.remove(), 450);
}

async function refreshScreenshot() {
  if (document.hidden || !currentSession?.id || currentSession.browserMode === "local" || screenshotPending) return;
  if (Date.now() - lastActionShotAt < 450) return;
  screenshotPending = true;
  try {
    const data = await api(`/api/login/${encodeURIComponent(currentSession.id)}/screenshot`, { method: "GET" });
    applyScreenshot(data.screenshot);
  } catch {
  } finally {
    screenshotPending = false;
  }
}

function queueBrowserAction(action, value) {
  if (!currentSession?.id) return Promise.resolve();
  const sessionId = currentSession.id;
  actionChain = actionChain.then(async () => {
    if (currentSession?.id !== sessionId) return;
    try {
      const data = await api(`/api/login/${encodeURIComponent(sessionId)}/action`, json({ action, value }));
      if (data.session) renderSession(data.session);
      if (data.screenshot) {
        lastActionShotAt = Date.now();
        applyScreenshot(data.screenshot);
      }
    } catch (error) {
      toast(error.message, true);
    }
  });
  return actionChain;
}

$("browser-frame").addEventListener("click", (event) => {
  if (!currentSession?.id) return;
  const image = event.currentTarget;
  const box = image.getBoundingClientRect();
  const natW = image.naturalWidth;
  const natH = image.naturalHeight;
  if (!natW || !natH || !box.width || !box.height) return;
  const imgRatio = natW / natH;
  const boxRatio = box.width / box.height;
  let renderW = box.width;
  let renderH = box.height;
  let offsetX = 0;
  let offsetY = 0;
  if (imgRatio > boxRatio) {
    renderH = box.width / imgRatio;
    offsetY = (box.height - renderH) / 2;
  } else {
    renderW = box.height * imgRatio;
    offsetX = (box.width - renderW) / 2;
  }
  const relX = event.clientX - box.left - offsetX;
  const relY = event.clientY - box.top - offsetY;
  if (relX < 0 || relY < 0 || relX > renderW || relY > renderH) return;
  const targetW = lastShotViewport?.width || natW;
  const targetH = lastShotViewport?.height || natH;
  const x = Math.max(0, Math.min(targetW - 1, Math.round((relX / renderW) * targetW)));
  const y = Math.max(0, Math.min(targetH - 1, Math.round((relY / renderH) * targetH)));
  $("browser-screen").focus({ preventScroll: true });
  showClickRipple(event.clientX, event.clientY);
  void queueBrowserAction("click", [x, y]);
});

$("browser-screen").addEventListener("keydown", (event) => {
  if (!currentSession?.id || currentSession.state !== "browser" || currentSession.browserMode === "local") return;
  if (event.isComposing || event.key === "Process") return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
    event.preventDefault();
    void queueBrowserAction("key", "Control+a");
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const specialKeys = new Set(["Enter", "Backspace", "Delete", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
  if (specialKeys.has(event.key)) {
    event.preventDefault();
    void queueBrowserAction("key", event.key);
    return;
  }
  if (event.key.length === 1) {
    event.preventDefault();
    void queueBrowserAction("type", event.key);
  }
});

$("browser-screen").addEventListener("paste", (event) => {
  if (!currentSession?.id || currentSession.state !== "browser" || currentSession.browserMode === "local") return;
  const pasted = event.clipboardData?.getData("text");
  if (!pasted) return;
  event.preventDefault();
  void queueBrowserAction("type", pasted);
});

$("browser-frame").addEventListener("wheel", (event) => {
  if (!currentSession?.id) return;
  event.preventDefault();
  pendingWheelY += Math.round(event.deltaY);
  if (wheelTimer) return;
  wheelTimer = setTimeout(() => {
    const dy = pendingWheelY;
    pendingWheelY = 0;
    wheelTimer = null;
    if (!currentSession?.id || !dy) return;
    void queueBrowserAction("scroll", [0, dy]);
  }, 140);
}, { passive: false });

function setExpanded(expand) {
  const card = $("browser-card");
  const button = $("browser-expand");
  if (!card || !button) return;
  card.classList.toggle("expanded", expand);
  button.textContent = expand ? t("还原", "Restore") : t("放大", "Expand");
}

$("browser-expand").addEventListener("click", () => setExpanded(!$("browser-card").classList.contains("expanded")));
$("toggle-cli").addEventListener("click", () => {
  manualCliOpen = !manualCliOpen;
  $("cli-toolbar").hidden = !manualCliOpen;
  if (manualCliOpen) $("cli-input").focus();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && $("browser-card")?.classList.contains("expanded") && document.activeElement !== $("browser-screen")) {
    setExpanded(false);
  }
});

$("browser-back").addEventListener("click", () => void queueBrowserAction("back"));
$("browser-reload").addEventListener("click", () => void queueBrowserAction("reload"));
$("browser-scroll-up").addEventListener("click", () => void queueBrowserAction("scroll", [0, -360]));
$("browser-scroll-down").addEventListener("click", () => void queueBrowserAction("scroll", [0, 360]));
$("browser-clear").addEventListener("click", () => void queueBrowserAction("clear"));
$("copy-login-url").addEventListener("click", () => {
  const url = $("browser-address")?.title || currentSession?.url || "";
  void copyText(url, t("登录链接已复制", "Login URL copied"), $("cli-input"));
});
$("copy-device-code").addEventListener("click", () => {
  void copyText(currentSession?.code || "", t("验证码已复制", "Code copied"), $("cli-input"));
});

async function startLogin() {
  if ($("start-login").disabled || loginStarting) return;
  const entry = selectedProviderEntry();
  const provider = entry?.id || $("provider").value;
  if (!provider) {
    toast(t("请选择供应商", "Please select a provider"), true);
    $("provider").focus();
    return;
  }
  loginStarting = true;
  hasLiveFrame = false;
  manualCliOpen = false;
  clearedLogSessionId = "";
  clearedLogCount = 0;
  clearedError = false;
  stopLaunchTicker();
  const browserMode = $("browser-mode").value;
  syncStartButtonState();
  $("browser-badge").textContent = "STARTING";
  $("browser-badge").className = "state-badge active";
  showEmptyScreen(
    "◎",
    browserMode === "local" ? t("正在准备登录链接…", "Preparing sign-in link…") : t("正在启动登录会话…", "Starting sign-in session…"),
    browserMode === "local"
      ? t("正在向 Magpie 请求认证地址", "Requesting OAuth URL from Magpie")
      : t("正在启动 Magpie 与隔离浏览器环境", "Initializing Magpie and isolated browser"),
    { loading: true, stage: 0, localMode: browserMode === "local" },
  );
  try {
    const mode = entry?.mode || "native";
    const data = await api("/api/login/start", json({
      provider,
      mode,
      browserMode,
      account: mode === "plugin" ? $("account").value : "",
      proxyId: $("proxy").value,
    }));
    renderSession(data.session);
    toast(browserMode === "local" ? t("正在获取链接…", "Fetching URL…") : t("正在启动浏览器…", "Starting browser…"));
  } catch (error) {
    stopLaunchTicker();
    showEmptyScreen("!", t("启动失败", "Failed to start"), error.message);
    $("browser-badge").textContent = "ERROR";
    $("browser-badge").className = "state-badge error";
    toast(error.message, true);
    if (String(error.message).includes("Chromium")) void loadEnvironment();
  } finally {
    loginStarting = false;
    syncStartButtonState();
  }
}

$("start-login").addEventListener("click", () => void startLogin());
$("login-form").addEventListener("submit", (event) => { event.preventDefault(); void startLogin(); });

$("cancel-login").addEventListener("click", async () => {
  if (!currentSession?.id) return;
  try {
    renderSession((await api(`/api/login/${encodeURIComponent(currentSession.id)}/cancel`, json({}))).session);
    toast(t("已取消登录", "Sign-in cancelled"));
  } catch (error) {
    toast(error.message, true);
  }
});

async function submitCliInput(text) {
  if (!currentSession?.id || !text.trim()) return;
  try {
    renderSession((await api(`/api/login/${encodeURIComponent(currentSession.id)}/input`, json({ text: text.trim() }))).session);
    toast(t("已提交", "Submitted"));
  } catch (error) {
    toast(error.message, true);
  }
}

$("send-text").addEventListener("click", () => {
  const input = $("browser-text");
  const text = input.value;
  if (!text) return;
  input.value = "";
  void queueBrowserAction("type", text);
});
$("browser-text").addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); $("send-text").click(); }
});

$("send-cli-input").addEventListener("click", () => {
  const input = $("cli-input");
  const text = input.value;
  if (!text.trim()) return;
  input.value = "";
  void submitCliInput(text);
});
$("cli-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); $("send-cli-input").click(); }
});

document.querySelectorAll("[data-key]").forEach((button) => button.addEventListener("click", () => {
  void queueBrowserAction("key", button.dataset.key);
}));

$("clear-log").addEventListener("click", () => {
  clearedLogSessionId = currentSession?.id || "__idle__";
  clearedLogCount = currentSession?.logs?.length || 0;
  clearedError = Boolean(currentSession?.error);
  $("logs").textContent = t("日志已清空。", "Log cleared.");
  $("log-preview").textContent = t("已清空", "Cleared");
  toast(t("日志已清空", "Log cleared"));
});
$("provider").addEventListener("change", renderAccounts);
$("browser-mode").addEventListener("change", syncStartButtonState);
$("refresh-accounts").addEventListener("click", async () => {
  const button = $("refresh-accounts");
  button.disabled = true;
  await Promise.all([loadProviders().catch(() => {}), loadAccounts()]);
  button.disabled = false;
  toast(t("已刷新", "Refreshed"));
});

function formatProxyTest(tested) {
  if (!tested) return "";
  if (!tested.ok) return ` · ✗ ${escapeHtml(tested.error || "failed")}`;
  const parts = [`✓ ${tested.latencyMs}ms`];
  if (tested.country) parts.push(tested.country);
  if (tested.timezone) parts.push(tested.timezone);
  if (tested.ip) parts.push(tested.ip);
  return ` · ${escapeHtml(parts.join(" · "))}`;
}

async function loadProxies() {
  try {
    const data = await api("/api/proxies", { method: "GET" });
    const list = data.proxies || [];
    const currentProxy = $("proxy").value;
    $("proxy-list").innerHTML = list.length
      ? list.map((proxy) => `<div class="proxy-row"><div><strong><span class="proto-tag">${escapeHtml(proxy.type)}</span><span class="proxy-title-text">${escapeHtml(proxy.name)}</span></strong><small>${escapeHtml(proxy.host)}:${proxy.port}${proxy.username ? ` · ${t("含认证", "auth")}` : ""}${formatProxyTest(proxy.lastTest)}</small></div><div class="proxy-actions"><button type="button" data-test="${escapeHtml(proxy.id)}">${t("测速", "Test")}</button><button type="button" class="danger" data-delete="${escapeHtml(proxy.id)}">${t("删除", "Delete")}</button></div></div>`).join("")
      : `<div class="empty">${t("暂无代理配置，可在右侧单个添加或批量导入。", "No proxies configured yet—add or import on the right.")}</div>`;
    $("proxy").innerHTML = `<option value="">${t("直连", "Direct")}</option>` + list.map((proxy) => {
      const region = proxy.lastTest?.country ? ` · ${proxy.lastTest.country}` : "";
      return `<option value="${escapeHtml(proxy.id)}">${escapeHtml(proxy.name)} (${escapeHtml(proxy.type)}${escapeHtml(region)})</option>`;
    }).join("");
    if (list.some((proxy) => proxy.id === currentProxy)) $("proxy").value = currentProxy;
    document.querySelectorAll("[data-test]").forEach((button) => {
      button.onclick = async () => {
        button.disabled = true;
        try {
          const res = await api(`/api/proxies/${encodeURIComponent(button.dataset.test)}/test`, json({}));
          await loadProxies();
          const r = res.result;
          const detail = [r.latencyMs ? `${r.latencyMs}ms` : "", r.country, r.timezone].filter(Boolean).join(" · ");
          toast(r.ok ? t(`可用 · ${detail}`, `OK · ${detail}`) : t(`失败 · ${r.error}`, `Failed · ${r.error}`), !r.ok);
        } catch (error) {
          toast(error.message, true);
        } finally {
          button.disabled = false;
        }
      };
    });
    document.querySelectorAll("[data-delete]").forEach((button) => {
      button.onclick = async () => {
        try {
          await api(`/api/proxies/${encodeURIComponent(button.dataset.delete)}`, { method: "DELETE" });
          await loadProxies();
          toast(t("已删除", "Deleted"));
        } catch (error) {
          toast(error.message, true);
        }
      };
    });
  } catch (error) {
    toast(error.message, true);
  }
}

async function saveProxy() {
  const button = $("save-proxy");
  if (button.disabled) return;
  const name = $("proxy-name").value.trim();
  const host = $("proxy-host").value.trim();
  const port = Number($("proxy-port").value);
  if (!name) { toast(t("请填写名称", "Enter a name"), true); $("proxy-name").focus(); return; }
  if (!host) { toast(t("请填写主机", "Enter a host"), true); $("proxy-host").focus(); return; }
  if (!Number.isInteger(port) || port < 1 || port > 65535) { toast(t("端口需在 1–65535", "Port must be 1–65535"), true); $("proxy-port").focus(); return; }
  button.disabled = true;
  try {
    await api("/api/proxies", json({ name, type: $("proxy-type").value, host, port, username: $("proxy-user").value, password: $("proxy-password").value }));
    $("proxy-form").reset();
    await loadProxies();
    toast(t("已保存", "Saved"));
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

$("save-proxy").addEventListener("click", () => void saveProxy());
$("proxy-form").addEventListener("submit", (event) => { event.preventDefault(); void saveProxy(); });
$("proxy-form").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && event.target?.tagName === "INPUT") { event.preventDefault(); void saveProxy(); }
});

async function importProxies() {
  const button = $("bulk-import");
  if (button.disabled) return;
  const text = $("proxy-bulk").value;
  if (!text.trim()) { toast(t("请粘贴代理地址", "Paste proxy addresses"), true); $("proxy-bulk").focus(); return; }
  button.disabled = true;
  try {
    const data = await api("/api/proxies/bulk", json({ text, type: $("proxy-bulk-type").value }));
    await loadProxies();
    const message = t(`导入 ${data.added.length} · 跳过 ${data.skipped.length} · 错误 ${data.errors.length}`, `Added ${data.added.length} · Skipped ${data.skipped.length} · Errors ${data.errors.length}`);
    $("proxy-import-result").textContent = data.errors.length ? `${message}\n${data.errors.map((e) => `#${e.line}: ${e.error}`).join("\n")}` : message;
    $("proxy-import-result").hidden = false;
    toast(message, data.errors.length > 0);
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

$("bulk-import").addEventListener("click", () => void importProxies());
$("proxy-bulk-form").addEventListener("submit", (event) => { event.preventDefault(); void importProxies(); });
$("refresh-proxies").addEventListener("click", () => void loadProxies());

function setEnvironmentAlert(environment, job) {
  const browser = environment.browser || {};
  const alert = $("environment-alert");
  const message = $("environment-alert-message");
  const buttons = [$("install-environment"), $("install-environment-inline")].filter(Boolean);
  const ready = browser.installed;
  $("start-login").dataset.environmentReady = ready ? "true" : "false";
  syncStartButtonState();
  if (ready) {
    alert.hidden = true;
    buttons.forEach((button) => { button.hidden = true; button.disabled = false; });
    return;
  }
  alert.hidden = false;
  if (job?.state === "running") {
    message.textContent = t("正在安装运行环境，请稍候…", "Installing runtime, please wait…");
    buttons.forEach((button) => { button.hidden = false; button.disabled = true; button.textContent = t("安装中…", "Installing…"); });
  } else if (environment.canInstall) {
    message.textContent = t(`未找到 Chromium，可一键运行 ${environment.installer?.label || "包管理器"} 安装。`, `Chromium missing. Ready to install via ${environment.installer?.label || "package manager"}.`);
    buttons.forEach((button) => { button.hidden = false; button.disabled = false; button.textContent = t("一键安装", "Install"); });
  } else {
    message.textContent = t("未找到 Chromium，可切到「仅链接（本机打开）」模式。", "Chromium missing. Switch to Link-only mode or install Chromium.");
    buttons.forEach((button) => { button.hidden = true; button.disabled = false; });
  }
}

function syncEnvironmentPolling(running) {
  if (running && !environmentTimer) environmentTimer = setInterval(() => void loadEnvironment(), 2500);
  else if (!running && environmentTimer) { clearInterval(environmentTimer); environmentTimer = null; }
}

async function loadEnvironment() {
  try {
    const data = await api("/api/environment", { method: "GET" });
    const environment = data.environment || {};
    lastEnvironment = environment;
    const browser = environment.browser || {};
    const display = environment.display || {};
    const job = data.installJob;
    setEnvironmentAlert(environment, job);
    syncEnvironmentPolling(job?.state === "running");
    renderAbout();
    const badge = $("environment-badge");
    const summary = $("environment-summary");
    const install = $("install-environment");
    const output = $("environment-output");
    if (job?.state === "running") {
      badge.className = "state-badge active";
      badge.textContent = t("安装中", "Installing");
      summary.textContent = t("正在安装 Chromium / Xvfb / 中文字体…", "Installing Chromium / Xvfb / CJK fonts…");
      install.hidden = false;
      install.disabled = true;
      output.hidden = true;
      return;
    }
    install.disabled = false;
    install.textContent = t("一键安装缺失项", "Install missing");
    if (browser.installed) {
      const allReady = Boolean(display.ready && display.cjkFonts);
      badge.className = `state-badge ${allReady ? "done" : "active"}`;
      badge.textContent = allReady ? t("全部就绪", "All ready") : t("可补全", "Partial");
      summary.textContent = [
        `Chromium: ${browser.executable}${browser.version ? ` (${browser.version})` : ""}`,
        `Display : ${display.xvfb || display.mode}`,
        `CJK Font: ${display.cjkFonts ? "OK" : "Missing"}`,
      ].join("\n");
      install.hidden = allReady || !environment.canInstall;
    } else if (environment.canInstall) {
      badge.className = "state-badge error";
      badge.textContent = t("未安装", "Missing");
      summary.textContent = `${t("可执行", "Available")}: ${environment.installer?.label || ""}`;
      install.hidden = false;
    } else {
      badge.className = "state-badge error";
      badge.textContent = t("环境缺失", "Missing");
      summary.textContent = t("未找到 Chromium，也未检测到受支持的 Linux 包管理器。", "Chromium and supported package manager not found.");
      install.hidden = true;
    }
    if (job?.state === "error") {
      output.hidden = false;
      output.textContent = `${job.error || "install_failed"}\n${job.output || ""}`.trim();
    } else {
      output.hidden = true;
      output.textContent = "";
    }
  } catch (error) {
    syncEnvironmentPolling(false);
    $("environment-badge").textContent = t("检测失败", "Failed");
    $("environment-summary").textContent = error.message;
  }
}

async function triggerInstall() {
  try {
    await api("/api/environment/install", json({}));
    toast(t("已开始安装", "Installation started"));
    await loadEnvironment();
  } catch (error) {
    toast(error.message, true);
  }
}

$("detect-environment").addEventListener("click", () => void loadEnvironment());
$("install-environment").addEventListener("click", () => void triggerInstall());
$("install-environment-inline").addEventListener("click", () => void triggerInstall());
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    void loadProviders().catch(() => {});
    void pollState();
    if (currentSession?.id && currentSession.browserMode !== "local") void refreshScreenshot();
  }
});

applyTranslations();
setBrowserControlsEnabled(false);
renderAbout();
setInterval(pollState, 1200);
void bootstrapProviders();
void loadAccounts();
void loadProxies();
void loadEnvironment();
void pollState();
