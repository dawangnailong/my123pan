// End-to-end test of extension/background.js against a real bridge server,
// with 123pan's HTTP API mocked. Run with: node test/background-integration.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { startBridgeServer, bridgeRequest } from "../src/bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const realFetch = globalThis.fetch.bind(globalThis);
const token = "test-bridge-token";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "my123pan-bg-"));
const srv = await startBridgeServer({ port: 0, host: "127.0.0.1", token });
const baseUrl = srv.url;

const apiCalls = [];
const putParts = [];
let downloadBytes = Buffer.from("FAKE-DOWNLOAD-CONTENT-" + "z".repeat(5000));

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
}

function apiPath(input) {
  const u = new URL(typeof input === "string" ? input : input.url);
  return u;
}

async function mockedFetch(input, init = {}) {
  const urlStr = typeof input === "string" ? input : input.url;
  const method = String(init.method || (typeof input === "object" ? input.method : "GET") || "GET").toUpperCase();
  // Bridge requests + blob downloads go to the real local bridge.
  if (urlStr.startsWith(baseUrl)) return realFetch(input, init);

  const u = new URL(urlStr);
  if (u.hostname === "api.123278.com") {
    const p = u.pathname.replace(/^\/b\/api\//, "");
    const auth = init.headers?.Authorization || init.headers?.get?.("Authorization");
    if (p.startsWith("upload/")) {
      assert.equal(auth, "Bearer test-author-token");
    }
    const bodyText = typeof init.body === "string" ? init.body : undefined;
    const body = bodyText ? JSON.parse(bodyText) : undefined;
    apiCalls.push({ method, path: p, body });
    if (p === "upload/v1/oss/file/create") {
      assert.equal(body.filename, "cover.png");
      assert.equal(body.type, 1);
      assert.equal(body.etag.length, 32);
      return jsonResponse({ code: 0, data: { preuploadID: "pre-1", sliceSize: 65536 } });
    }
    if (p === "upload/v1/oss/file/get_upload_url") {
      return jsonResponse({ code: 0, data: { presignedURL: `https://fake-oss.test/put/${body.sliceNo}` } });
    }
    if (p === "upload/v1/oss/file/upload_complete") {
      return jsonResponse({ code: 0, data: { async: true } });
    }
    if (p === "upload/v1/oss/file/upload_async_result") {
      return jsonResponse({ code: 0, data: { completed: true, Info: { FileId: 555, FileName: "cover.png" } } });
    }
    if (p === "file/list/new") {
      return jsonResponse({ code: 0, data: { InfoList: [{ FileId: 7, FileName: "cover.png", Etag: "e1", S3KeyFlag: "k1", Type: 0, Size: 12 }] } });
    }
    if (p === "file/info") {
      return jsonResponse({ code: 0, data: { infoList: [{ FileId: 7, FileName: "cover.png", Etag: "e1", S3KeyFlag: "k1", Type: 0, Size: downloadBytes.length }] } });
    }
    if (p === "v2/file/download_info" || p === "file/download_info") {
      return jsonResponse({ code: 0, data: { DownloadUrl: "https://fake-cdn.test/dl/7" } });
    }
    throw new Error("unmocked API path: " + p);
  }
  if (u.hostname === "fake-oss.test" && method === "PUT") {
    const part = Buffer.from(await new Response(init.body).arrayBuffer());
    putParts.push(part.length);
    return new Response(null, { status: 200, headers: { ETag: `"etag-${putParts.length}"` } });
  }
  if (u.hostname === "fake-cdn.test") {
    return new Response(downloadBytes, { status: 200, headers: { "content-type": "application/octet-stream" } });
  }
  throw new Error(`unmocked fetch: ${method} ${urlStr}`);
}

const fakeBrowser = {
  storage: {
    local: {
      _data: { bridgeUrl: baseUrl, token },
      async get(defaults) { return { ...defaults, ...this._data }; },
      async set(obj) { Object.assign(this._data, obj); },
    },
  },
  runtime: {
    onMessage: { addListener(fn) { fakeBrowser._listener = fn; } },
  },
  tabs: {
    async query() { return [{ id: 1, url: "https://yun.123pan.cn/", active: true }]; },
    async sendMessage(tabId, msg) {
      if (msg.type === "MY123PAN_GET_AUTH") {
        return { token: "test-author-token", loginUuid: "login-uuid-1", href: "https://yun.123pan.cn/", origin: "https://yun.123pan.cn" };
      }
      return undefined;
    },
  },
};

const context = {
  browser: fakeBrowser,
  fetch: mockedFetch,
  URL,
  Response,
  Request,
  Headers,
  AbortController,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  console,
  TextEncoder,
  TextDecoder,
  Buffer: undefined,
};
vm.createContext(context);
const bgSource = fs.readFileSync(path.join(__dirname, "..", "extension", "background.js"), "utf8");
new vm.Script(bgSource, { filename: "background.js" }).runInContext(context);

// Give the poll loop a moment to hit /v1/next.
await new Promise((r) => setTimeout(r, 300));

// --- upload via bridge ---
const upFile = path.join(tmp, "payload-to-upload.bin");
const upData = crypto.randomBytes(150_000 + 11);
fs.writeFileSync(upFile, upData);
const up = await bridgeRequest({
  baseUrl, token, path: "/api/command", method: "POST",
  body: { action: "upload", filePath: upFile, remoteName: "cover.png", parentFileID: 0 },
});
assert.equal(up.ok, true);
assert.equal(up.result.fileId, 555);
assert.equal(up.result.parts, Math.ceil(upData.length / 65536));
assert.equal(putParts.reduce((a, b) => a + b, 0), upData.length);
assert.equal(apiCalls.filter((c) => c.path === "upload/v1/oss/file/get_upload_url").length, up.result.parts);
console.log("background upload ok:", up.result);

// --- list via bridge ---
const list = await bridgeRequest({
  baseUrl, token, path: "/api/command", method: "POST", body: { action: "list", parentFileID: 0 },
});
assert.equal(list.result.data.InfoList[0].FileName, "cover.png");
console.log("background list ok");

// --- download via bridge ---
const dlPath = path.join(tmp, "downloaded.bin");
const dl = await bridgeRequest({
  baseUrl, token, path: "/api/command", method: "POST",
  body: { action: "download", fileId: 7, savePath: dlPath },
});
assert.equal(dl.ok, true);
assert.equal(dl.bytes, downloadBytes.length);
assert.ok(fs.readFileSync(dlPath).equals(downloadBytes));
console.log("background download ok:", dl.bytes, "bytes");

// --- popup-style messages ---
const statusMsg = await fakeBrowser._listener({ type: "MY123PAN_STATUS" });
assert.equal(statusMsg.status.connected, true);
const authMsg = await fakeBrowser._listener({ type: "MY123PAN_TEST_AUTH" });
assert.equal(authMsg.ok, true);
assert.equal(authMsg.tokenPrefix, "test-autho");
assert.equal(authMsg.loginUuidPresent, true);
console.log("popup message handlers ok");

await srv.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log("background integration passed");
process.exit(0);
