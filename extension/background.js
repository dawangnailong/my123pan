// Background event page: long-polls the localhost CLI bridge, pulls an upload
// blob or metadata request, executes it against 123pan's web API using the
// logged-in page's authorToken, and reports the result back.
//
// The API calls below mirror what the official drive frontend (yun.123pan.cn)
// performs; see docs/123pan-api-notes.md for the extracted call sites.

const API_BASE = "https://api.123278.com/b/api/";
const DEFAULTS = { bridgeUrl: "http://127.0.0.1:8787", token: "" };
const BASE_TAB_RE = /^https:\/\/(yun\.123pan\.cn|(www\.)?123pan\.com)(\/|$)/i;

let settings = { ...DEFAULTS };
let loopRunning = false;
let status = {
  connected: false,
  lastPoll: 0,
  lastError: "",
  lastResult: null,
  processing: null,
  startedAt: Date.now(),
};

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function normalizeBridge(url) {
  return String(url || DEFAULTS.bridgeUrl).replace(/\/+$/, "");
}
async function loadSettings() {
  try {
    const got = await browser.storage.local.get(DEFAULTS);
    settings = { ...DEFAULTS, ...got };
  } catch {}
  return settings;
}

async function apiRequest(method, apiPath, { auth, query, body } = {}) {
  const url = new URL(apiPath.replace(/^\/+/, ""), API_BASE);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  const headers = {
    "platform": "web",
    "App-Version": "3",
    "LoginUuid": auth?.loginUuid || "",
    "Authorization": `Bearer ${auth?.token || ""}`,
  };
  if (method !== "GET") headers["Content-Type"] = "application/json;charset=UTF-8";
  const res = await fetch(url.toString(), {
    method,
    headers,
    credentials: "include",
    cache: "no-store",
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); }
  catch { throw new Error(`123pan API ${apiPath} returned HTTP ${res.status} non-JSON: ${text.slice(0, 200)}`); }
  if (!res.ok) throw new Error(`123pan API ${apiPath} HTTP ${res.status}: ${json?.message || text.slice(0, 200)}`);
  return json;
}

async function candidateTabs() {
  const all = await browser.tabs.query({});
  return all
    .filter((t) => t.url && BASE_TAB_RE.test(t.url))
    .sort((a, b) => Number(b.active) - Number(a.active));
}

async function getAuth() {
  const tabs = await candidateTabs();
  if (tabs.length === 0) {
    throw new Error("请先在 Firefox 中打开并登录 https://yun.123pan.cn/（或 www.123pan.com 的网盘页）");
  }
  const errors = [];
  for (const tab of tabs) {
    try {
      const resp = await browser.tabs.sendMessage(tab.id, { type: "MY123PAN_GET_AUTH" });
      if (resp?.token) {
        return { token: resp.token, loginUuid: resp.loginUuid || "", href: resp.href || tab.url, tabId: tab.id };
      }
      errors.push(`${tab.url}: no authorToken`);
    } catch (e) {
      errors.push(`${tab.url}: ${e?.message || e}`);
    }
  }
  throw new Error(`未在 123pan 页面找到 authorToken（请确认已登录并刷新页面）：${errors.join("; ")}`);
}

function extractInfoFileId(data) {
  if (!data || typeof data !== "object") return null;
  return (
    data.Info?.FileId ?? data.info?.FileId ?? data.fileInfo?.FileId ??
    data.file_info?.FileId ?? data.FileId ?? data.fileId ?? null
  );
}

async function uploadCommand(cmd) {
  const auth = await getAuth();
  const blobRes = await fetch(cmd.blobUrl, { cache: "no-store" });
  if (!blobRes.ok) throw new Error(`bridge blob fetch failed: HTTP ${blobRes.status}`);
  const buf = await blobRes.arrayBuffer();
  if (Number(cmd.size) >= 0 && buf.byteLength !== Number(cmd.size)) {
    throw new Error(`upload blob size mismatch: got ${buf.byteLength}, expected ${cmd.size}`);
  }
  const create = await apiRequest("POST", "upload/v1/oss/file/create", {
    auth,
    body: {
      etag: cmd.md5,
      filename: cmd.remoteName || cmd.filename,
      parentFileID: Number(cmd.parentFileID || 0),
      size: buf.byteLength,
      type: 1,
    },
  });
  if (Number(create.code) !== 0) {
    throw new Error(`create upload task failed: code=${create.code} ${create.message || ""}`);
  }
  const cdata = create.data || {};
  if (cdata.reuse) {
    return { reuse: true, fileId: extractInfoFileId(cdata), info: cdata.Info || null };
  }
  const preuploadID = cdata.preuploadID;
  const sliceSize = Number(cdata.sliceSize);
  if (!preuploadID || !sliceSize) {
    throw new Error(`upload create response missing preuploadID/sliceSize: ${JSON.stringify(create).slice(0, 300)}`);
  }
  let sliceNo = 1;
  let parts = 0;
  for (let off = 0; off < buf.byteLength; off += sliceSize) {
    const part = buf.slice(off, Math.min(off + sliceSize, buf.byteLength));
    const gu = await apiRequest("POST", "upload/v1/oss/file/get_upload_url", {
      auth,
      body: { sliceNo, preuploadID },
    });
    if (Number(gu.code) !== 0 || !gu.data?.presignedURL) {
      throw new Error(`get upload url failed at slice ${sliceNo}: code=${gu.code} ${gu.message || ""}`);
    }
    const put = await fetch(gu.data.presignedURL, { method: "PUT", body: part });
    if (!put.ok) throw new Error(`presigned PUT failed at slice ${sliceNo}: HTTP ${put.status}`);
    parts++;
    sliceNo++;
  }
  const complete = await apiRequest("POST", "upload/v1/oss/file/upload_complete", {
    auth,
    body: { preuploadID },
  });
  if (Number(complete.code) !== 0) {
    throw new Error(`upload complete failed: code=${complete.code} ${complete.message || ""}`);
  }
  let finalData = complete.data || {};
  if (finalData.async || extractInfoFileId(finalData) == null) {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const ar = await apiRequest("POST", "upload/v1/oss/file/upload_async_result", {
        auth,
        body: { preuploadID },
      });
      if (Number(ar.code) !== 0) throw new Error(`upload async result failed: code=${ar.code} ${ar.message || ""}`);
      const d = ar.data || {};
      if (d.completed) { finalData = { ...finalData, ...d }; break; }
      await sleep(1000);
    }
  }
  return {
    reuse: false,
    fileId: extractInfoFileId(finalData) ?? extractInfoFileId(cdata) ?? extractInfoFileId(complete),
    parts,
    preuploadID,
    info: finalData.Info || finalData,
  };
}

async function resolveFileInfo(fileId, meta, auth) {
  const out = { ...(meta || {}) };
  const haveAll = ["etag", "Etag", "ETag"].some((k) => out[k] !== undefined) &&
    ["s3KeyFlag", "s3keyFlag", "S3KeyFlag"].some((k) => out[k] !== undefined) &&
    ["fileName", "FileName"].some((k) => out[k] !== undefined) &&
    ["size", "Size"].some((k) => out[k] !== undefined);
  if (haveAll) return out;
  try {
    const fi = await apiRequest("POST", "file/info", { auth, body: { fileIdList: [Number(fileId)] } });
    const d = fi.data || {};
    const cand =
      (Array.isArray(d.infoList) && d.infoList[0]) ||
      (Array.isArray(d.InfoList) && d.InfoList[0]) ||
      (Array.isArray(d.info) && d.info[0]) ||
      (Array.isArray(d.fileInfo) && d.fileInfo[0]) ||
      (Array.isArray(d.file_info) && d.file_info[0]) ||
      d.Info || d.info || d.file || null;
    if (cand && typeof cand === "object") return { ...cand, ...out };
  } catch (e) {
    // Keep whatever metadata the CLI supplied; the download_info call may still succeed.
  }
  return out;
}

async function fetchFollowingDownloadUrl(url, depth = 0) {
  if (depth > 4) throw new Error("download redirect chain too deep");
  const res = await fetch(url, { credentials: "include", cache: "no-store" });
  if (!res.ok) throw new Error(`download fetch failed: HTTP ${res.status}`);
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("application/json")) {
    const j = await res.json();
    if (j.code !== undefined && Number(j.code) !== 0) {
      throw new Error(`download URL returned code=${j.code} ${j.message || ""}`);
    }
    const next = j.data?.redirect_url || j.data?.downloadUrl || j.data?.DownloadUrl ||
      j.redirect_url || j.downloadUrl || j.DownloadUrl || j.url;
    if (!next) throw new Error(`download URL JSON has no redirect link: ${JSON.stringify(j).slice(0, 200)}`);
    return fetchFollowingDownloadUrl(next, depth + 1);
  }
  return await res.arrayBuffer();
}

async function downloadCommand(cmd) {
  const auth = await getAuth();
  const info = await resolveFileInfo(cmd.fileId, cmd.meta, auth);
  const etag = info.etag ?? info.Etag ?? info.ETag ?? "";
  const s3keyFlag = info.s3KeyFlag ?? info.S3KeyFlag ?? info.s3keyFlag ?? "";
  const fileName = info.fileName ?? info.FileName ?? "";
  const size = Number(info.size ?? info.Size ?? 0);
  const type = Number(info.type ?? info.Type ?? 0);
  if (!etag || !fileName) {
    throw new Error("缺少文件元数据（etag/fileName）；请先用 list 查看文件并用 --etag/--s3key/--type/--file-name/--size 传入");
  }
  const params = { driveId: 0, etag, fileId: Number(cmd.fileId), s3keyFlag, type, fileName, size };
  let di = await apiRequest("POST", "v2/file/download_info", { auth, body: params });
  if (Number(di.code) !== 0) {
    // Some accounts/paths are still served by the older endpoint.
    const legacy = await apiRequest("POST", "file/download_info", { auth, body: params });
    if (Number(legacy.code) === 0) di = legacy;
  }
  if (Number(di.code) !== 0) throw new Error(`download_info failed: code=${di.code} ${di.message || ""}`);
  const url = di.data?.DownloadUrl || di.data?.downloadUrl || di.data?.redirect_url || di.data?.url;
  if (!url) throw new Error(`download_info returned no DownloadUrl: ${JSON.stringify(di).slice(0, 300)}`);
  const buf = await fetchFollowingDownloadUrl(url);
  const up = await fetch(cmd.blobUploadUrl, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: buf,
  });
  if (!up.ok) throw new Error(`posting download to bridge failed: HTTP ${up.status}`);
  return { fileId: Number(cmd.fileId), fileName, bytes: buf.byteLength, meta: params };
}

async function listCommand(cmd) {
  const auth = await getAuth();
  const json = await apiRequest("GET", "file/list/new", {
    auth,
    query: {
      driveId: 0,
      limit: Number(cmd.limit || 100),
      next: 0,
      orderBy: "update_time",
      orderDirection: "desc",
      parentFileId: Number(cmd.parentFileID || 0),
      trashed: false,
      SearchData: "",
      Page: 1,
      OnlyLookAbnormalFile: 0,
      event: "homeListFile",
      operateType: 1,
      inDirectSpace: false,
      fileCategory: 0,
      isSearchOrder: false,
      "fileTypes[]": 0,
    },
  });
  if (Number(json.code) !== 0) throw new Error(`file list failed: code=${json.code} ${json.message || ""}`);
  return json;
}

async function handleCommand(cmd) {
  switch (cmd.action) {
    case "ping": {
      const auth = await getAuth();
      return { ok: true, time: Date.now(), href: auth.href };
    }
    case "list": return listCommand(cmd);
    case "upload": return uploadCommand(cmd);
    case "download": return downloadCommand(cmd);
    default: throw new Error(`unknown bridge command: ${cmd.action}`);
  }
}

async function postResult(cmd, payload) {
  const base = normalizeBridge(settings.bridgeUrl);
  const res = await fetch(`${base}/v1/result?token=${encodeURIComponent(settings.token)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: cmd.id, ...payload }),
  });
  if (!res.ok) throw new Error(`postResult HTTP ${res.status}`);
}

async function pollLoop() {
  if (loopRunning) return;
  loopRunning = true;
  try {
    for (;;) {
      await loadSettings();
      if (!settings.token) {
        status.connected = false;
        status.lastError = "未配置桥接 token（打开扩展弹窗，从 my123pan bridge 输出中粘贴 URL 和 token）";
        await sleep(2000);
        continue;
      }
      const base = normalizeBridge(settings.bridgeUrl);
      let data;
      try {
        const res = await fetch(`${base}/v1/next?token=${encodeURIComponent(settings.token)}&wait=25`, { cache: "no-store" });
        if (!res.ok) {
          status.connected = false;
          status.lastError = `bridge HTTP ${res.status}`;
          await sleep(2000);
          continue;
        }
        data = await res.json();
      } catch (e) {
        status.connected = false;
        status.lastError = `无法连接 bridge ${base}：${e?.message || e}`;
        await sleep(2000);
        continue;
      }
      status.connected = true;
      status.lastPoll = Date.now();
      status.lastError = "";
      if (!data.command) continue;
      const cmd = data.command;
      status.processing = { action: cmd.action, id: cmd.id, startedAt: Date.now() };
      try {
        const result = await handleCommand(cmd);
        await postResult(cmd, { ok: true, result });
        status.lastResult = { ok: true, action: cmd.action, at: Date.now(), result };
      } catch (e) {
        const message = e?.message || String(e);
        try { await postResult(cmd, { ok: false, error: message }); } catch {}
        status.lastResult = { ok: false, action: cmd.action, at: Date.now(), error: message };
      } finally {
        status.processing = null;
      }
    }
  } finally {
    loopRunning = false;
    setTimeout(() => { pollLoop().catch(() => {}); }, 3000);
  }
}

browser.runtime.onMessage.addListener((msg) => {
  if (!msg || typeof msg !== "object") return undefined;
  if (msg.type === "MY123PAN_HEARTBEAT") {
    pollLoop().catch(() => {});
    return Promise.resolve({ ok: true, at: Date.now() });
  }
  if (msg.type === "MY123PAN_STATUS") {
    return Promise.resolve({
      status,
      settings: { bridgeUrl: settings.bridgeUrl, hasToken: Boolean(settings.token) },
    });
  }
  if (msg.type === "MY123PAN_SAVE_SETTINGS") {
    return (async () => {
      const next = {
        bridgeUrl: normalizeBridge(msg.bridgeUrl || settings.bridgeUrl),
        token: String(msg.token ?? settings.token ?? "").trim(),
      };
      await browser.storage.local.set(next);
      settings = { ...settings, ...next };
      status.connected = false;
      status.lastError = "";
      return { ok: true, settings: { bridgeUrl: settings.bridgeUrl, hasToken: Boolean(settings.token) } };
    })();
  }
  if (msg.type === "MY123PAN_TEST_AUTH") {
    return (async () => {
      try {
        const auth = await getAuth();
        return {
          ok: true,
          href: auth.href,
          loginUuidPresent: Boolean(auth.loginUuid),
          tokenPrefix: auth.token.slice(0, 10),
          tokenLength: auth.token.length,
        };
      } catch (e) {
        return { ok: false, error: e?.message || String(e) };
      }
    })();
  }
  if (msg.type === "MY123PAN_RECONNECT") {
    status.connected = false;
    status.lastError = "";
    pollLoop().catch(() => {});
    return Promise.resolve({ ok: true });
  }
  return undefined;
});

loadSettings().then(() => pollLoop()).catch(() => {});

// Wake the event page periodically when no 123pan tab is open to heartbeat.
if (browser.alarms) {
  try { browser.alarms.create("my123pan-keepalive", { periodInMinutes: 1 }); } catch {}
  browser.alarms.onAlarm.addListener(() => { pollLoop().catch(() => {}); });
}
