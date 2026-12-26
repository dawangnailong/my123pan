// Runs in the 123pan page's origin so it can read the same localStorage the
// official web app uses (authorToken / LoginUuid).
(() => {
  function readAuth() {
    let ls = null;
    try {
      const w = window.wrappedJSObject;
      if (w && w.localStorage) ls = w.localStorage;
    } catch {}
    if (!ls) {
      try { ls = window.localStorage; } catch (e) { return { error: String(e) }; }
    }
    if (!ls) return { error: "localStorage unavailable" };
    const get = (k) => {
      try { return ls.getItem(k); } catch { return null; }
    };
    const keys = [];
    try {
      for (let i = 0; i < ls.length; i++) {
        const k = ls.key(i);
        if (k && /token|login|auth|user/i.test(k)) keys.push(k);
      }
    } catch {}
    return {
      token: get("authorToken"),
      loginUuid: get("LoginUuid"),
      accessToken: get("accessToken"),
      href: location.href,
      origin: location.origin,
      keys,
    };
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "MY123PAN_GET_AUTH") {
      return Promise.resolve(readAuth());
    }
    if (msg && msg.type === "MY123PAN_PING") {
      return Promise.resolve({ ok: true, origin: location.origin, href: location.href });
    }
    return undefined;
  });

  // Firefox MV3 background pages are event pages and can be suspended after
  // ~30s idle. A heartbeat from an open 123pan tab keeps the long-poll bridge
  // loop alive; if the page is closed, the background alarms wake it instead.
  const heartbeat = () => {
    try {
      const p = browser.runtime.sendMessage({ type: "MY123PAN_HEARTBEAT", at: Date.now() });
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {}
  };
  heartbeat();
  setInterval(heartbeat, 15000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) heartbeat(); });
})();
