const $ = (id) => document.getElementById(id);

function fmtTime(ts) {
  if (!ts) return "—";
  try { return new Date(ts).toLocaleTimeString(); } catch { return String(ts); }
}

function summarizeResult(r) {
  if (!r) return "—";
  if (r.ok === false) return `失败：${(r.error || "").slice(0, 160)}`;
  const res = r.result || {};
  if (r.action === "upload") {
    const id = res.fileId ?? res.result?.fileId ?? "?";
    return `上传完成 fileId=${id}${res.parts ? ` parts=${res.parts}` : ""}`;
  }
  if (r.action === "download") return `下载完成 bytes=${res.bytes ?? "?"}`;
  if (r.action === "list") return "列表已返回";
  if (r.action === "ping") return "pong";
  return "完成";
}

async function refresh() {
  try {
    const resp = await browser.runtime.sendMessage({ type: "MY123PAN_STATUS" });
    const { status, settings } = resp;
    $("bridgeUrl").value = $("bridgeUrl").value || settings.bridgeUrl || "http://127.0.0.1:8787";
    if (document.activeElement !== $("token")) {
      // never render the token itself here; only show whether one is stored
      $("token").placeholder = settings.hasToken ? "已保存（留空保持不变）" : "从 bridge 终端输出复制";
    }
    const state = $("bridgeState");
    if (status.connected) {
      state.textContent = "已连接";
      state.className = "ok";
    } else {
      state.textContent = status.lastError ? `未连接（${status.lastError}）` : "等待连接…";
      state.className = "error";
    }
    $("lastPoll").textContent = fmtTime(status.lastPoll);
    $("processing").textContent = status.processing ? `${status.processing.action} (${fmtTime(status.processing.startedAt)})` : "—";
    $("lastResult").textContent = summarizeResult(status.lastResult);
    $("error").textContent = status.lastError || "";
  } catch (e) {
    $("error").textContent = String(e?.message || e);
  }
}

$("save").addEventListener("click", async () => {
  const bridgeUrl = $("bridgeUrl").value.trim() || "http://127.0.0.1:8787";
  const tokenInput = $("token").value.trim();
  const resp0 = await browser.runtime.sendMessage({ type: "MY123PAN_STATUS" });
  const token = tokenInput || (resp0?.settings?.hasToken ? undefined : "");
  const payload = { type: "MY123PAN_SAVE_SETTINGS", bridgeUrl };
  if (token !== undefined) payload.token = token;
  await browser.runtime.sendMessage(payload);
  await browser.runtime.sendMessage({ type: "MY123PAN_RECONNECT" });
  $("token").value = "";
  $("error").textContent = "";
  await refresh();
});

$("testAuth").addEventListener("click", async () => {
  $("authState").textContent = "检查中…";
  try {
    const r = await browser.runtime.sendMessage({ type: "MY123PAN_TEST_AUTH" });
    if (r.ok) {
      $("authState").textContent = `已找到 authorToken（${r.tokenPrefix}…，长度 ${r.tokenLength}，LoginUuid ${r.loginUuidPresent ? "有" : "无"}）于 ${r.href}`;
      $("authState").className = "ok";
    } else {
      $("authState").textContent = r.error || "未找到";
      $("authState").className = "error";
    }
  } catch (e) {
    $("authState").textContent = String(e?.message || e);
    $("authState").className = "error";
  }
});

refresh();
setInterval(refresh, 1500);
