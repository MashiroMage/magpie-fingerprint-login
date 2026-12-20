(() => {
  const bridge = window.magpie;
  const title = document.getElementById("title");
  const status = document.getElementById("status");
  const retry = document.getElementById("retry");
  let isZh = String(navigator.language || "en").toLowerCase().startsWith("zh");
  const tr = (zh, en) => (isZh ? zh : en);
  const paint = () => {
    document.documentElement.lang = isZh ? "zh-CN" : "en";
    document.title = tr("指纹登录", "Fingerprint Login");
    title.textContent = tr("指纹登录", "Fingerprint Login");
    status.textContent = tr("正在连接服务…", "Connecting to service…");
    retry.textContent = tr("重试", "Retry");
  };
  paint();
  const fail = (message) => { status.textContent = message; retry.hidden = false; retry.onclick = () => location.reload(); };
  (async () => {
    try { await bridge?.ready; } catch {}
    const lang = String(bridge?.theme?.lang || navigator.language || "en");
    isZh = lang.toLowerCase().startsWith("zh");
    paint();
    let port = 3496;
    let service = "";
    try {
      const options = await bridge?.options?.get?.();
      const value = Number(options?.port);
      if (Number.isInteger(value) && value > 0 && value <= 65535) port = value;
    } catch {}
    try { if (typeof bridge?.service === "string") service = bridge.service; } catch {}
    const target = new URL(service || `http://127.0.0.1:${port}/`, location.href);
    if (!target.pathname.endsWith("/")) target.pathname += "/";
    target.searchParams.set("lang", lang);
    try {
      const rawProviders = await bridge?.read?.("providers:list");
      const list = Array.isArray(rawProviders) ? rawProviders : Array.isArray(rawProviders?.providers) ? rawProviders.providers : [];
      const compact = list
        .map((entry) => ({ id: entry?.id || entry?.provider || "", name: entry?.name || entry?.title || "" }))
        .filter((entry) => entry.id);
      if (compact.length) {
        target.hash = `providers=${encodeURIComponent(JSON.stringify({ ok: true, value: compact }))}`;
      }
    } catch {}
    let attempts = 0;
    const navigate = () => {
      attempts += 1;
      const next = new URL(target.href);
      if (attempts > 1) next.searchParams.set("retry", String(attempts));
      location.replace(next.href);
      if (attempts >= 120) fail(tr("服务没有响应，请稍后重试。", "Service did not respond. Please try again."));
    };
    navigate();
    const timer = setInterval(navigate, 1500);
    addEventListener("pagehide", () => clearInterval(timer), { once: true });
  })().catch((error) => fail(tr(`服务没有响应。${String(error?.message || error)}`, `Service error: ${String(error?.message || error)}`)));
})();
