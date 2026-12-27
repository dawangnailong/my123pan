// Background event page: long-polls the localhost CLI bridge, pulls an upload
// blob or metadata request, executes it against 123pan's web API using the
// logged-in page's authorToken, and reports the result back.
//
// The API calls below mirror what the official drive frontend (yun.123pan.cn)
// performs; see docs/123pan-api-notes.md for the extracted call sites.

const API_BASE = "https://api.123278.com/b/api/";
const DEFAULTS = { bridgeUrl: "http://127.0.0.1:8787", token: "" };
const BASE_TAB_RE = /^https:\/\/(yun\.123pan\.cn|(www\.)?123pan\.com)(\/|$)/i;
const PLATFORM = "web";
const APP_VERSION = "3";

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

// --- dykey request signature -------------------------------------------------
// The official frontend attaches a query parameter `<h>=<o>-<n>-<sig>` to every
// API request. Without it the API answers {"code":-1,"message":"非法请求"}.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Dec(str) {
  let crc = 0xffffffff;
  const bytes = (() => {
    // Match the frontend's UTF-8 (2/3-byte) byte expansion.
    const out = [];
    const normalized = String(str).replace(/\\r\\n/g, "\n");
    for (let i = 0; i < normalized.length; i++) {
      const c = normalized.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push((c >> 6) | 0xc0, (c & 0x3f) | 0x80);
      else out.push((c >> 12) | 0xe0, ((c >> 6) & 0x3f) | 0x80, (c & 0x3f) | 0x80);
    }
    return out;
  })();
  for (const b of bytes) crc = ((crc >>> 8) ^ CRC_TABLE[(crc ^ b) & 0xff]) >>> 0;
  return ((crc ^ 0xffffffff) >>> 0).toString(10);
}

const DYKEY_CHARS = ["a", "d", "e", "f", "g", "h", "l", "m", "y", "i", "j", "n", "o", "p", "k", "q", "r", "s", "t", "u", "b", "c", "v", "w", "s", "z"];

function dykey(pathname) {
  const o = Math.round((Date.now() + 60 * new Date().getTimezoneOffset() * 1000 + 288e5) / 1000).toString();
  const n = Math.round(1e7 * Math.random());
  const ts = Number(o) * 1000;
  const tzMs = 6e4 * new Date(ts).getTimezoneOffset();
  const d = new Date(ts + tzMs + 36e5 * 8);
  const pad2 = (x) => (x < 10 ? `0${x}` : String(x));
  const digits = [d.getFullYear(), pad2(d.getMonth() + 1), pad2(d.getDate()), pad2(d.getHours()), pad2(d.getMinutes())].join("");
  let p = "";
  for (const ch of digits) p += DYKEY_CHARS[Number(ch)];
  const h = crc32Dec(p);
  const sig = crc32Dec(`${o}|${n}|${pathname}|${PLATFORM}|${APP_VERSION}|${h}`);
  return `${h}=${o}-${n}-${sig}`;
}

async function apiRequest(method, apiPath, { auth, query, body } = {}) {
  const url = new URL(apiPath.replace(/^\/+/, ""), API_BASE);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  const signed = dykey(url.pathname);
  url.search = url.search ? `?${signed}&${url.search.slice(1)}` : `?${signed}`;
  const headers = {
    "platform": PLATFORM,
    "App-Version": APP_VERSION,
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

function unwrap(json, label) {
  if (Number(json?.code) !== 0) {
    throw new Error(`${label} 失败: code=${json?.code} ${json?.message || ""}`);
  }
  return json?.data ?? {};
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

function toFileIdList(ids) {
  return ids.map((id) => ({ FileId: Number(id) }));
}

// --- upload (mirrors the frontend uploader: upload_request -> part auth -> PUT -> complete) ---
async function uploadCommand(cmd) {
  const auth = await getAuth();
  const blobRes = await fetch(cmd.blobUrl, { cache: "no-store" });
  if (!blobRes.ok) throw new Error(`bridge blob fetch failed: HTTP ${blobRes.status}`);
  const buf = await blobRes.arrayBuffer();
  if (Number(cmd.size) >= 0 && buf.byteLength !== Number(cmd.size)) {
    throw new Error(`upload blob size mismatch: got ${buf.byteLength}, expected ${cmd.size}`);
  }
  const fileName = String(cmd.remoteName || cmd.filename);
  const parentFileId = Number(cmd.parentFileId || 0);
  const duplicate = cmd.duplicate !== undefined && cmd.duplicate !== null ? Number(cmd.duplicate) : undefined;

  let ur = await apiRequest("POST", "file/upload_request", {
    auth,
    body: {
      driveId: 0,
      etag: String(cmd.md5 || ""),
      fileName,
      parentFileId,
      size: buf.byteLength,
      type: 0,
      RequestSource: null,
      ...(duplicate ? { duplicate } : {}),
    },
  });
  if (Number(ur.code) === 5060 && duplicate === undefined) {
    // Name conflict: the frontend asks the user; here we retry keeping both copies.
    ur = await apiRequest("POST", "file/upload_request", {
      auth,
      body: { driveId: 0, etag: String(cmd.md5 || ""), fileName, parentFileId, size: buf.byteLength, type: 0, RequestSource: null, duplicate: 1 },
    });
  }
  const s = unwrap(ur, "upload_request");
  if (s.Reuse && s.Info) {
    return { reuse: true, fileId: s.Info.FileId, fileName: s.Info.FileName || fileName, parentFileId: s.Info.ParentFileId ?? parentFileId, size: buf.byteLength, info: s.Info };
  }

  const uploadId = s.UploadId;
  const key = s.Key;
  const bucket = s.Bucket;
  let cloudFileId = s.FileId;
  const storageNode = s.StorageNode;
  const sliceSize = Number(s.SliceSize) || buf.byteLength || 1;
  const uploadFileStatus = Number(s.UploadFileStatus);
  const isOnePart = sliceSize > 0 && buf.byteLength <= sliceSize;

  if (!uploadId || !key || !bucket) {
    throw new Error(`upload_request response missing session fields: ${JSON.stringify(ur).slice(0, 400)}`);
  }

  const parts = [];
  if (buf.byteLength === 0) {
    parts.push({ blob: buf.slice(0, 0), done: false, etag: null });
  } else {
    for (let off = 0; off < buf.byteLength; off += sliceSize) {
      parts.push({ blob: buf.slice(off, Math.min(off + sliceSize, buf.byteLength)), done: false, etag: null });
    }
  }

  let uploadedParts = 0;
  if (uploadFileStatus !== 255) {
    if (parts.length > 1) {
      const lp = await apiRequest("POST", "file/s3_list_upload_parts", {
        auth,
        body: { bucket, key, uploadId, StorageNode: storageNode },
      });
      if (Number(lp.code) === 0) {
        const doneParts = lp.data?.Parts ?? lp.data?.parts ?? [];
        for (const p of doneParts) {
          const idx = Number(p.PartNumber ?? 0) - 1;
          if (idx < 0 || idx >= parts.length) continue;
          const size = Number(p.Size ?? 0);
          const complete = size === sliceSize || (idx === parts.length - 1 && size !== 0);
          if (complete) { parts[idx].done = true; parts[idx].etag = p.ETag; }
        }
      }
    }
    const pending = [];
    for (let i = 0; i < parts.length; i++) if (!parts[i].done) pending.push(i);
    if (pending.length > 0) {
      const endpoint = isOnePart ? "file/s3_upload_object/auth" : "file/s3_repare_upload_parts_batch";
      const prepared = await apiRequest("POST", endpoint, {
        auth,
        body: {
          bucket,
          key,
          partNumberStart: pending[0] + 1,
          partNumberEnd: pending[pending.length - 1] + 2,
          uploadId,
          StorageNode: storageNode,
        },
      });
      const pdata = unwrap(prepared, "准备上传分片");
      const urls = pdata.presignedUrls || {};
      const extraHeaders = pdata.headers && typeof pdata.headers === "object" ? pdata.headers : null;
      for (const idx of pending) {
        const partNumber = idx + 1;
        const url = urls[partNumber] ?? urls[String(partNumber)];
        if (!url) throw new Error(`缺少分片 ${partNumber} 的上传地址`);
        const put = await fetch(url, {
          method: "PUT",
          headers: extraHeaders ? { ...extraHeaders } : undefined,
          body: parts[idx].blob,
        });
        if (!put.ok) throw new Error(`分片 ${partNumber} 上传失败: HTTP ${put.status}`);
        const etag = put.headers.get("ETag");
        if (!etag) throw new Error(`分片 ${partNumber} 响应缺少 ETag`);
        parts[idx].done = true;
        parts[idx].etag = etag;
        uploadedParts++;
      }
    }
  }

  const completeBody = {
    fileId: cloudFileId,
    bucket,
    fileSize: buf.byteLength,
    key,
    isMultipart: !isOnePart,
    uploadId,
    StorageNode: storageNode,
  };
  let fileInfo = null;
  if (uploadFileStatus === 255) {
    fileInfo = await pollUploadComplete(auth, completeBody, 0);
  } else {
    const comp = await apiRequest("POST", "file/upload_complete/v2", { auth, body: completeBody });
    const cdata = unwrap(comp, "合并分片");
    if (cdata.file_info) fileInfo = cdata.file_info;
    else fileInfo = await pollUploadComplete(auth, completeBody, Number(cdata.duration ?? 2));
  }
  cloudFileId = extractInfoFileId(fileInfo) ?? cloudFileId;
  return {
    reuse: false,
    fileId: cloudFileId,
    fileName: fileInfo?.FileName || fileName,
    parentFileId: fileInfo?.ParentFileId ?? parentFileId,
    size: buf.byteLength,
    parts: parts.length,
    uploadedParts,
    uploadId,
  };
}

async function pollUploadComplete(auth, params, intervalSec) {
  const deadline = Date.now() + 900_000;
  let delay = Math.max(1, Number(intervalSec) || 2);
  for (;;) {
    if (Date.now() > deadline) throw new Error("等待服务端合并文件超时（900s）");
    const r = await apiRequest("GET", "file/upload_complete/result", { auth, query: params });
    const d = unwrap(r, "查询合并结果");
    if (d.file_info) return d.file_info;
    delay = Number(d.duration ?? delay) || delay;
    await sleep(delay * 1000);
  }
}

// --- download ----------------------------------------------------------------
async function resolveFileInfo(fileId, meta, auth) {
  const out = { ...(meta || {}) };
  const haveAll = ["etag", "Etag", "ETag"].some((k) => out[k] !== undefined) &&
    ["s3KeyFlag", "s3keyFlag", "S3KeyFlag"].some((k) => out[k] !== undefined) &&
    ["fileName", "FileName"].some((k) => out[k] !== undefined) &&
    ["size", "Size"].some((k) => out[k] !== undefined);
  if (haveAll) return out;
  try {
    const fi = await apiRequest("POST", "file/info", { auth, body: { fileIdList: [{ fileId: Number(fileId) }] } });
    const d = fi.data || {};
    const cand =
      (Array.isArray(d.infoList) && d.infoList[0]) ||
      (Array.isArray(d.InfoList) && d.InfoList[0]) ||
      null;
    if (cand && typeof cand === "object") return { ...cand, ...out };
    out.__fileInfoError = "no infoList entry; data keys=" + Object.keys(d).join(",") + " raw=" + JSON.stringify(fi).slice(0, 400);
  } catch (e) {
    out.__fileInfoError = String(e?.message || e);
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
    throw new Error(`缺少文件元数据（etag/fileName）；请先用 list 查看文件并用 --etag/--s3key/--type/--file-name/--size 传入 (file/info: ${info.__fileInfoError || "no candidate fields"})`);
  }
  const params = { driveId: 0, etag, fileId: Number(cmd.fileId), s3keyFlag, type, fileName, size };
  let di = await apiRequest("POST", "v2/file/download_info", { auth, body: params });
  if (Number(di.code) !== 0) {
    // Some accounts/paths are still served by the older endpoint.
    const legacy = await apiRequest("POST", "file/download_info", { auth, body: params });
    if (Number(legacy.code) === 0) di = legacy;
  }
  if (Number(di.code) !== 0) throw new Error(`download_info failed: code=${di.code} ${di.message || ""}`);
  const d = di.data || {};
  const url = d.DownloadUrl || d.downloadUrl || d.redirect_url || d.url ||
    (Array.isArray(d.dispatchList) && d.dispatchList[0]?.prefix && d.downloadPath
      ? d.dispatchList[0].prefix + d.downloadPath
      : null);
  if (!url) throw new Error(`download_info returned no DownloadUrl: ${JSON.stringify(di).slice(0, 2500)}`);
  const buf = await fetchFollowingDownloadUrl(url);
  const up = await fetch(cmd.blobUploadUrl, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: buf,
  });
  if (!up.ok) throw new Error(`posting download to bridge failed: HTTP ${up.status}`);
  return { fileId: Number(cmd.fileId), fileName, bytes: buf.byteLength, meta: params };
}

// --- list (mirrors file/list/new) --------------------------------------------
async function listCommand(cmd) {
  const auth = await getAuth();
  const trashed = Boolean(cmd.trashed);
  const search = cmd.search !== undefined && cmd.search !== null ? String(cmd.search) : "";
  const query = {
    driveId: 0,
    limit: Number(cmd.limit || 100),
    next: cmd.next !== undefined && cmd.next !== null ? cmd.next : 0,
    orderBy: cmd.orderBy || "update_time",
    orderDirection: cmd.orderDirection || "desc",
    parentFileId: Number(cmd.parentFileId || 0),
    trashed,
    SearchData: search,
    Page: Number(cmd.page || 1),
    OnlyLookAbnormalFile: 0,
    event: trashed ? "recycleListFile" : "homeListFile",
    operateType: 1,
    inDirectSpace: false,
    fileCategory: 0,
    isSearchOrder: false,
    "fileTypes[]": 0,
  };
  if (search) delete query.orderBy;
  const json = await apiRequest("GET", "file/list/new", { auth, query });
  if (Number(json.code) !== 0) throw new Error(`file list failed: code=${json.code} ${json.message || ""}`);
  return json;
}

async function managementCommand(cmd) {
  const auth = await getAuth();
  const ids = (cmd.fileIds || (cmd.fileId !== undefined ? [cmd.fileId] : [])).map(Number).filter(Number.isFinite);
  switch (cmd.action) {
    case "mkdir": {
      const data = await apiRequest("POST", "file/upload_request", {
        auth,
        body: {
          driveId: 0, etag: "", size: 0, type: 1, duplicate: 1, RequestSource: null,
          fileName: String(cmd.name || ""),
          parentFileId: Number(cmd.parentFileId || 0),
        },
      });
      const d = unwrap(data, "mkdir");
      const info = d.Info || d;
      return { fileId: info.FileId, fileName: info.FileName || cmd.name, parentFileId: info.ParentFileId ?? Number(cmd.parentFileId || 0), code: data.code };
    }
    case "rename": {
      if (!ids.length) throw new Error("rename requires fileId");
      const r = await apiRequest("POST", "file/rename", {
        auth,
        body: { driveId: 0, fileId: ids[0], fileName: String(cmd.name || ""), duplicate: 1, RequestSource: null },
      });
      const d = unwrap(r, "rename");
      return { fileId: ids[0], fileName: d.Info?.FileName ?? String(cmd.name || ""), code: r.code };
    }
    case "move": {
      if (!ids.length) throw new Error("move requires fileIds");
      if (cmd.parentFileId === undefined || cmd.parentFileId === null) throw new Error("move requires parentFileId");
      const r = await apiRequest("POST", "file/mod_pid", {
        auth,
        body: { RequestSource: null, event: "fileMove", fileIdList: toFileIdList(ids), operatePlace: 1, parentFileId: Number(cmd.parentFileId) },
      });
      return { code: r.code, message: r.message, data: unwrap(r, "move") };
    }
    case "trash": {
      if (!ids.length) throw new Error("trash requires fileIds");
      const r = await apiRequest("POST", "file/trash", {
        auth,
        body: { RequestSource: null, driveId: 0, event: "intoRecycle", fileTrashInfoList: toFileIdList(ids), operatePlace: 1, operation: true },
      });
      return { code: r.code, message: r.message, data: unwrap(r, "trash") };
    }
    case "restore": {
      if (!ids.length) throw new Error("restore requires fileIds");
      const r = await apiRequest("POST", "file/trash", {
        auth,
        body: { driveId: 0, fileTrashInfoList: toFileIdList(ids), operation: false, event: "recycleRestore", operatePlace: 1, RequestSource: null, safeBox: false },
      });
      return { code: r.code, message: r.message, data: unwrap(r, "restore") };
    }
    case "delete": {
      if (!ids.length) throw new Error("delete requires fileIds");
      const r = await apiRequest("POST", "file/delete", {
        auth,
        body: { fileIdList: ids.map((id) => ({ fileId: id })), event: "recycleDelete", operatePlace: 1, RequestSource: null },
      });
      return { code: r.code, message: r.message, data: unwrap(r, "delete") };
    }
    case "info": {
      if (!ids.length) throw new Error("info requires fileIds");
      const r = await apiRequest("POST", "file/info", { auth, body: { fileIdList: ids.map((id) => ({ fileId: id })) } });
      return { code: r.code, message: r.message, data: unwrap(r, "file/info") };
    }
    default:
      throw new Error(`unknown management action: ${cmd.action}`);
  }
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
    case "mkdir":
    case "rename":
    case "move":
    case "trash":
    case "restore":
    case "delete":
    case "info":
      return managementCommand(cmd);
    case "api": {
      // Escape hatch: call an arbitrary 123pan web API endpoint through the
      // logged-in page's auth. Method/path/body mirror apiRequest.
      const auth = await getAuth();
      if (!/^[a-z0-9_\/\-\[\]]+$/i.test(String(cmd.path || ""))) {
        throw new Error("invalid api path");
      }
      return apiRequest(String(cmd.method || "GET").toUpperCase(), String(cmd.path), {
        auth,
        query: cmd.query || undefined,
        body: cmd.body,
      });
    }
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
        status.lastPoll = Date.now();
      }
    }
  } finally {
    loopRunning = false;
    setTimeout(() => { pollLoop().catch(() => {}); }, 3000);
  }
}

// Watchdog: recover if the loop ever stalls (e.g. a fetch that never settles).
setInterval(() => {
  if (loopRunning && Date.now() - status.lastPoll > 90_000) {
    loopRunning = false;
    pollLoop().catch(() => {});
  }
}, 15_000);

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
