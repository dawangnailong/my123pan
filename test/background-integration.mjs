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
const uploadData = crypto.randomBytes(150_000 + 11);
const downloadBytes = Buffer.from("FAKE-DOWNLOAD-CONTENT-" + "z".repeat(5000));
const SLICE_SIZE = 65536;

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
}

async function mockedFetch(input, init = {}) {
  const urlStr = typeof input === "string" ? input : input.url;
  const method = String(init.method || (typeof input === "object" ? input.method : "GET") || "GET").toUpperCase();
  // Bridge requests + blob downloads go to the real local bridge.
  if (urlStr.startsWith(baseUrl)) return realFetch(input, init);

  const u = new URL(urlStr);
  if (u.hostname === "api.123278.com") {
    // Every API request must carry the dykey signature query parameter.
    const firstParam = [...u.searchParams.entries()][0];
    assert.ok(firstParam, `missing signature param on ${u.pathname}`);
    assert.match(firstParam[0], /^\d+$/, "signature param name should be the decimal CRC");
    assert.match(firstParam[1], /^\d+-\d+-\d+$/, "signature param value should be o-n-sig");
    assert.equal(init.headers?.platform, "web");
    assert.equal(init.headers?.["App-Version"], "3");

    const p = u.pathname.replace(/^\/b\/api\//, "");
    const auth = init.headers?.Authorization || init.headers?.get?.("Authorization");
    assert.equal(auth, "Bearer test-author-token");
    const bodyText = typeof init.body === "string" ? init.body : undefined;
    const body = bodyText ? JSON.parse(bodyText) : undefined;
    const query = Object.fromEntries(u.searchParams.entries());
    apiCalls.push({ method, path: p, body, query });

    if (p === "file/upload_request") {
      if (body.type === 1) {
        assert.equal(body.fileName, "new-folder");
        assert.equal(body.parentFileId, 0);
        return jsonResponse({ code: 0, data: { Info: { FileId: 900, FileName: "new-folder", ParentFileId: 0 } } });
      }
      assert.equal(body.fileName, "cover.png");
      assert.equal(body.type, 0);
      assert.equal(body.etag, crypto.createHash("md5").update(uploadData).digest("hex"));
      assert.equal(body.size, uploadData.length);
      return jsonResponse({
        code: 0,
        data: {
          Key: "k/upload-key", Bucket: "123-bucket", FileId: 700, Reuse: false,
          UploadId: "up-1", StorageNode: "m8012", SliceSize: SLICE_SIZE, UploadFileStatus: 0,
        },
      });
    }
    if (p === "file/s3_repare_upload_parts_batch" || p === "file/s3_upload_object/auth") {
      assert.equal(body.bucket, "123-bucket");
      assert.equal(body.key, "k/upload-key");
      assert.equal(body.uploadId, "up-1");
      const urls = {};
      for (let n = Number(body.partNumberStart); n < Number(body.partNumberEnd); n++) {
        urls[n] = `https://fake-oss.test/put/${n}`;
      }
      return jsonResponse({ code: 0, data: { presignedUrls: urls, headers: { "x-oss-header": "1" } } });
    }
    if (p === "file/s3_list_upload_parts") {
      return jsonResponse({ code: 0, data: { Parts: [] } });
    }
    if (p === "file/upload_complete/v2") {
      assert.equal(body.fileId, 700);
      assert.equal(body.isMultipart, true);
      assert.equal(body.fileSize, uploadData.length);
      return jsonResponse({ code: 0, data: { duration: 0.01 } });
    }
    if (p === "file/upload_complete/result") {
      assert.equal(query.fileId, "700");
      assert.equal(query.StorageNode, "m8012");
      return jsonResponse({ code: 0, data: { file_info: { FileId: 555, FileName: "cover.png", ParentFileId: 0, Size: uploadData.length } } });
    }
    if (p === "file/list/new") {
      if (query.SearchData === "cover") {
        return jsonResponse({ code: 0, data: { Next: "-1", InfoList: [{ FileId: 7, FileName: "cover.png", Type: 0, Size: 12 }], searchTotal: 1 } });
      }
      if (query.trashed === "true") {
        return jsonResponse({ code: 0, data: { Next: "-1", InfoList: [{ FileId: 8, FileName: "old.png", Type: 0, Size: 5, Trashed: true }] } });
      }
      if (query.parentFileId === "0") {
        return jsonResponse({ code: 0, data: { Next: "p2", InfoList: [{ FileId: 7, FileName: "cover.png", Type: 0, Size: 12 }, { FileId: 901, FileName: "dirA", Type: 1, Size: 0 }] } });
      }
      return jsonResponse({ code: 0, data: { Next: "-1", InfoList: [] } });
    }
    if (p === "file/info") {
      assert.equal(body.fileIdList[0].fileId, 7);
      return jsonResponse({ code: 0, data: { infoList: [{ FileId: 7, FileName: "cover.png", Etag: "e1", S3KeyFlag: "k1", Type: 0, Size: downloadBytes.length }] } });
    }
    if (p === "v2/file/download_info" || p === "file/download_info") {
      return jsonResponse({ code: 0, data: { dispatchList: [{ prefix: "https://fake-cdn.test" }], downloadPath: "/dl/7" } });
    }
    if (p === "file/rename") {
      return jsonResponse({ code: 0, data: { Info: { FileId: body.fileId, FileName: body.fileName } } });
    }
    if (p === "file/mod_pid") {
      assert.equal(body.event, "fileMove");
      assert.equal(body.parentFileId, 900);
      assert.deepEqual(body.fileIdList, [{ FileId: 7 }]);
      return jsonResponse({ code: 0, data: {} });
    }
    if (p === "file/trash") {
      assert.equal(body.fileTrashInfoList[0].FileId, 7);
      if (body.operation === true) assert.equal(body.event, "intoRecycle");
      else assert.equal(body.event, "recycleRestore");
      return jsonResponse({ code: 0, data: {} });
    }
    if (p === "file/delete") {
      assert.deepEqual(body.fileIdList, [{ fileId: 7 }]);
      assert.equal(body.event, "recycleDelete");
      return jsonResponse({ code: 0, data: {} });
    }
    throw new Error("unmocked API path: " + p);
  }
  if (u.hostname === "fake-oss.test" && method === "PUT") {
    const part = Buffer.from(await new Response(init.body).arrayBuffer());
    putParts.push({ n: u.pathname.split("/").pop(), length: part.length, header: init.headers?.["x-oss-header"] });
    assert.equal(init.headers?.["x-oss-header"], "1");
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
  URLSearchParams,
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

const call = (body) => bridgeRequest({ baseUrl, token, path: "/api/command", method: "POST", body });

// --- upload via bridge (new uploader protocol) ---
const upFile = path.join(tmp, "payload-to-upload.bin");
fs.writeFileSync(upFile, uploadData);
const up = await call({ action: "upload", filePath: upFile, remoteName: "cover.png", parentFileId: 0 });
assert.equal(up.ok, true);
assert.equal(up.result.fileId, 555);
assert.equal(up.result.parts, Math.ceil(uploadData.length / SLICE_SIZE));
assert.equal(up.result.uploadedParts, up.result.parts);
assert.equal(putParts.reduce((a, b) => a + b.length, 0), uploadData.length);
assert.deepEqual(putParts.map((p) => Number(p.n)), [1, 2, 3]);
assert.equal(apiCalls.filter((c) => c.path === "file/upload_request").length, 1);
assert.equal(apiCalls.filter((c) => c.path === "file/s3_repare_upload_parts_batch").length, 1);
assert.equal(apiCalls.filter((c) => c.path === "file/upload_complete/v2").length, 1);
assert.equal(apiCalls.filter((c) => c.path === "file/upload_complete/result").length, 1);
console.log("background upload ok:", up.result);

// --- list via bridge ---
const list = await call({ action: "list", parentFileId: 0, next: 0, page: 1, trashed: false });
assert.equal(list.result.data.InfoList[0].FileName, "cover.png");
assert.equal(list.result.data.Next, "p2");
const listSearch = await call({ action: "list", search: "cover" });
assert.equal(listSearch.result.data.InfoList[0].FileId, 7);
const listTrash = await call({ action: "list", trashed: true });
assert.equal(listTrash.result.data.InfoList[0].Trashed, true);
const listCall = apiCalls.find((c) => c.path === "file/list/new" && c.query.trashed === "true");
assert.equal(listCall.query.event, "recycleListFile");
console.log("background list ok");

// --- management commands via bridge ---
const mk = await call({ action: "mkdir", name: "new-folder", parentFileId: 0 });
assert.equal(mk.result.fileId, 900);
const rn = await call({ action: "rename", fileId: 7, name: "renamed.png" });
assert.equal(rn.result.fileName, "renamed.png");
await call({ action: "move", fileIds: [7], parentFileId: 900 });
await call({ action: "trash", fileIds: [7] });
await call({ action: "restore", fileIds: [7] });
await call({ action: "delete", fileIds: [7] });
const inf = await call({ action: "info", fileIds: [7] });
assert.equal(inf.result.data.infoList[0].FileId, 7);
console.log("background management commands ok");

// --- download via bridge ---
const dlPath = path.join(tmp, "downloaded.bin");
const dl = await call({ action: "download", fileId: 7, savePath: dlPath });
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
