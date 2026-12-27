// Localhost bridge between the CLI and the Firefox extension.
//
//  CLI ──POST /api/command──▶ bridge ──GET /v1/next (long-poll)──▶ extension
//       ◀──── JSON result ────         ◀──POST /v1/result──────────
//                                         GET /v1/blob/:id (upload)
//                                         POST /v1/blob/:id (download)
//
// All endpoints bind to 127.0.0.1 and require the per-user token stored in
// ~/.config/my123pan/bridge.json (0600).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { md5Hex, sha256Hex } from "./crypto.mjs";

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

function readJson(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "content-type,x-bridge-token");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
}

export function startBridgeServer({ port = 8787, host = "127.0.0.1", token, baseUrl } = {}) {
  if (!token) throw new Error("bridge token is required");
  const state = {
    token,
    startedAt: Date.now(),
    lastSeen: 0,
    pending: [], // commands waiting for the extension to poll
    waiters: [], // extension long-poll responses waiting for a command
    commands: new Map(), // id -> in-flight command
    uploadBlobs: new Map(), // id -> {filePath, size, filename}
    downloadBlobs: new Map(), // id -> {savePath, uploaded, size}
  };

  let listeningPort = port;
  const resolvedBase = () => baseUrl || `http://${host}:${listeningPort}`;

  function authOk(req, url) {
    const supplied = req.headers["x-bridge-token"] || url.searchParams.get("token") || "";
    return typeof supplied === "string" && supplied === token;
  }

  function cleanupCommand(cmd) {
    state.commands.delete(cmd.id);
    if (cmd.timer) clearTimeout(cmd.timer);
    // Blob entries are tiny path records; keep them until the server stops so
    // the command handlers can read their final size after enqueue resolves.
  }

  function deliverCommand(cmd) {
    if (state.waiters.length > 0) {
      const waiter = state.waiters.shift();
      clearTimeout(waiter.timer);
      waiter.done = true;
      waiter.res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      waiter.res.end(JSON.stringify({ command: cmd.publicView }));
    } else {
      state.pending.push(cmd.publicView);
    }
  }

  function enqueueCommand(cmd, timeoutMs = DEFAULT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      cmd.resolve = resolve;
      cmd.reject = reject;
      cmd.publicView = cmd.publicView || { ...cmd, resolve: undefined, reject: undefined, timer: undefined };
      cmd.timer = setTimeout(() => {
        if (!state.commands.has(cmd.id)) return;
        state.pending = state.pending.filter((p) => p.id !== cmd.id);
        cleanupCommand(cmd);
        reject(new Error("timed out waiting for the browser extension"));
      }, timeoutMs);
      state.commands.set(cmd.id, cmd);
      deliverCommand(cmd);
    });
  }

  async function handleCommand(req, res, url) {
    if (!authOk(req, url)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
    let body;
    try { body = await readJson(req, 64 * 1024); } catch (err) { return sendJson(res, 400, { ok: false, error: err.message }); }
    const action = body.action;
    try {
      if (action === "upload") {
        const filePath = path.resolve(String(body.filePath || ""));
        const st = fs.statSync(filePath);
        if (!st.isFile()) throw new Error("upload path is not a file");
        const data = fs.readFileSync(filePath);
        const blobId = crypto.randomUUID();
        const filename = String(body.filename || path.basename(filePath));
        state.uploadBlobs.set(blobId, { filePath, size: data.length, filename });
        const cmd = {
          id: crypto.randomUUID(),
          action: "upload",
          blobId,
          filename,
          remoteName: String(body.remoteName || body.filename || filename),
          parentFileId: Number(body.parentFileId ?? body.parentFileID ?? 0),
          duplicate: body.duplicate !== undefined ? Number(body.duplicate) : undefined,
          size: data.length,
          md5: md5Hex(data),
          sha256: sha256Hex(data),
          blobUrl: `${resolvedBase()}/v1/blob/${blobId}?token=${encodeURIComponent(token)}`,
        };
        cmd.publicView = { ...cmd };
        const reply = await enqueueCommand(cmd, Number(body.timeoutMs) || DEFAULT_TIMEOUT_MS);
        return sendJson(res, 200, { ok: true, ...reply });
      }
      if (action === "download") {
        if (!body.fileId) throw new Error("download requires fileId");
        const savePath = path.resolve(String(body.savePath || "./download.bin"));
        fs.mkdirSync(path.dirname(savePath), { recursive: true });
        const blobId = crypto.randomUUID();
        state.downloadBlobs.set(blobId, { savePath, uploaded: false, size: 0 });
        const cmd = {
          id: crypto.randomUUID(),
          action: "download",
          blobId,
          fileId: Number(body.fileId),
          meta: body.meta || null,
          blobUploadUrl: `${resolvedBase()}/v1/blob/${blobId}?token=${encodeURIComponent(token)}`,
        };
        cmd.publicView = { ...cmd };
        const reply = await enqueueCommand(cmd, Number(body.timeoutMs) || DEFAULT_TIMEOUT_MS);
        const blob = state.downloadBlobs.get(blobId);
        if (!blob?.uploaded) throw new Error("extension reported success but did not upload a file blob");
        return sendJson(res, 200, { ok: true, fileId: cmd.fileId, savePath, bytes: blob.size, result: reply.result });
      }
      if (action === "list") {
        const cmd = {
          id: crypto.randomUUID(),
          action: "list",
          parentFileId: Number(body.parentFileId ?? body.parentFileID ?? 0),
          limit: Number(body.limit || 100),
          next: body.next ?? 0,
          page: Number(body.page || 1),
          trashed: Boolean(body.trashed),
          search: body.search !== undefined && body.search !== null ? String(body.search) : "",
          orderBy: body.orderBy || undefined,
          orderDirection: body.orderDirection || undefined,
        };
        cmd.publicView = { ...cmd };
        const reply = await enqueueCommand(cmd, Number(body.timeoutMs) || DEFAULT_TIMEOUT_MS);
        return sendJson(res, 200, { ok: true, result: reply.result });
      }
      if (["mkdir", "rename", "move", "trash", "restore", "delete", "info"].includes(action)) {
        const ids = (Array.isArray(body.fileIds) ? body.fileIds : body.fileId !== undefined ? [body.fileId] : [])
          .map((x) => Number(x))
          .filter((n) => Number.isFinite(n) && n > 0);
        const cmd = { id: crypto.randomUUID(), action, fileIds: ids };
        if (action === "mkdir") {
          cmd.name = String(body.name || "");
          cmd.parentFileId = Number(body.parentFileId ?? body.parentFileID ?? 0);
          if (!cmd.name) throw new Error("mkdir requires name");
        }
        if (action === "rename") {
          cmd.name = String(body.name ?? body.newName ?? "");
          if (!ids.length) throw new Error("rename requires fileId");
          if (!cmd.name) throw new Error("rename requires name");
        }
        if (action === "move") {
          if (!ids.length) throw new Error("move requires fileIds");
          if (body.parentFileId === undefined || body.parentFileId === null) throw new Error("move requires parentFileId");
          cmd.parentFileId = Number(body.parentFileId);
        }
        if (["trash", "restore", "delete", "info"].includes(action) && !ids.length) {
          throw new Error(`${action} requires fileIds`);
        }
        cmd.publicView = { ...cmd };
        const reply = await enqueueCommand(cmd, Number(body.timeoutMs) || DEFAULT_TIMEOUT_MS);
        return sendJson(res, 200, { ok: true, result: reply.result });
      }
      if (action === "api") {
        if (!body.path || !/^[a-zA-Z0-9_\/\-\[\]]+$/.test(String(body.path))) {
          throw new Error("api action requires a valid path");
        }
        const cmd = {
          id: crypto.randomUUID(),
          action: "api",
          method: String(body.method || "GET").toUpperCase(),
          path: String(body.path),
          query: body.query || undefined,
          body: body.body,
        };
        cmd.publicView = { ...cmd, body: body.body ? "[payload]" : undefined };
        const reply = await enqueueCommand(cmd, Number(body.timeoutMs) || DEFAULT_TIMEOUT_MS);
        return sendJson(res, 200, { ok: true, result: reply.result });
      }
      if (action === "ping") {
        const cmd = { id: crypto.randomUUID(), action: "ping" };
        cmd.publicView = { ...cmd };
        const reply = await enqueueCommand(cmd, Number(body.timeoutMs) || 30000);
        return sendJson(res, 200, { ok: true, result: reply.result });
      }
      throw new Error(`unknown action: ${action}`);
    } catch (err) {
      sendJson(res, 502, { ok: false, error: err?.message || String(err) });
    }
  }

  const server = http.createServer(async (req, res) => {
    setCors(res);
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    const url = new URL(req.url, resolvedBase());
    try {
      if (req.method === "POST" && url.pathname === "/api/command") return await handleCommand(req, res, url);
      if (req.method === "GET" && url.pathname === "/api/status") {
        if (!authOk(req, url)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
        return sendJson(res, 200, {
          ok: true,
          pending: state.pending.length,
          waiters: state.waiters.length,
          extensionConnected: Date.now() - state.lastSeen < 45_000,
          lastSeen: state.lastSeen,
          uptime: Date.now() - state.startedAt,
        });
      }
      if (req.method === "GET" && url.pathname === "/v1/next") {
        if (!authOk(req, url)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
        state.lastSeen = Date.now();
        if (state.pending.length > 0) return sendJson(res, 200, { command: state.pending.shift() });
        const waitMs = Math.min(Math.max(Number(url.searchParams.get("wait") || 25), 0), 30) * 1000;
        const waiter = { res, done: false, timer: null };
        waiter.timer = setTimeout(() => {
          if (waiter.done) return;
          waiter.done = true;
          state.waiters = state.waiters.filter((w) => w !== waiter);
          if (!res.headersSent) {
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ command: null }));
          }
        }, waitMs);
        state.waiters.push(waiter);
        req.on("close", () => {
          if (waiter.done) return;
          waiter.done = true;
          clearTimeout(waiter.timer);
          state.waiters = state.waiters.filter((w) => w !== waiter);
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/result") {
        if (!authOk(req, url)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
        let body;
        try { body = await readJson(req); } catch (err) { return sendJson(res, 400, { ok: false, error: err.message }); }
        const cmd = state.commands.get(body.id);
        if (!cmd) return sendJson(res, 404, { ok: false, error: "unknown or expired command id" });
        let finalReply;
        if (body.ok) {
          if (cmd.action === "download") {
            const blob = state.downloadBlobs.get(cmd.blobId);
            if (!blob?.uploaded) {
              cleanupCommand(cmd);
              cmd.reject(new Error("download finished without uploading bytes"));
              return sendJson(res, 200, { ok: true });
            }
            finalReply = { result: { ...(body.result || {}), savePath: blob.savePath, bytes: blob.size } };
          } else {
            finalReply = { result: body.result };
          }
          cleanupCommand(cmd);
          cmd.resolve(finalReply);
        } else {
          cleanupCommand(cmd);
          cmd.reject(new Error(body.error || "extension reported an error"));
        }
        return sendJson(res, 200, { ok: true });
      }
      const blobMatch = url.pathname.match(/^\/v1\/blob\/([0-9a-f-]+)$/i);
      if (blobMatch && req.method === "GET") {
        if (!authOk(req, url)) return sendJson(res, 404, { ok: false, error: "not found" });
        const blob = state.uploadBlobs.get(blobMatch[1]);
        if (!blob) return sendJson(res, 404, { ok: false, error: "unknown blob" });
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": blob.size,
          "Content-Disposition": `attachment; filename="upload.bin"`,
          "Cache-Control": "no-store",
        });
        const stream = fs.createReadStream(blob.filePath);
        stream.on("error", () => { try { res.destroy(); } catch {} });
        stream.pipe(res);
        return;
      }
      if (blobMatch && req.method === "POST") {
        if (!authOk(req, url)) return sendJson(res, 404, { ok: false, error: "not found" });
        const blob = state.downloadBlobs.get(blobMatch[1]);
        if (!blob) return sendJson(res, 404, { ok: false, error: "unknown blob" });
        const ws = fs.createWriteStream(blob.savePath, { flags: "w" });
        let size = 0;
        req.on("data", (c) => { size += c.length; });
        req.on("error", (err) => { ws.destroy(); if (!res.headersSent) sendJson(res, 400, { ok: false, error: err.message }); });
        ws.on("error", (err) => { if (!res.headersSent) sendJson(res, 500, { ok: false, error: err.message }); });
        ws.on("finish", () => {
          blob.uploaded = true;
          blob.size = size;
          sendJson(res, 200, { ok: true, bytes: size });
        });
        req.pipe(ws);
        return;
      }
      sendJson(res, 404, { ok: false, error: "not found" });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const actualPort = server.address().port;
      listeningPort = actualPort;
      const actualBase = baseUrl || `http://${host}:${actualPort}`;
      resolve({
        server,
        state,
        port: actualPort,
        host,
        url: actualBase,
        baseUrl: actualBase,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

export async function bridgeRequest({ baseUrl, token, path: p, method = "GET", body, timeoutMs = 10 * 60 * 1000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}${p}`, {
      method,
      headers: {
        "X-Bridge-Token": token,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`bridge HTTP ${res.status}: ${text.slice(0, 200)}`); }
    if (!res.ok || json.ok === false) throw new Error(json.error || `bridge HTTP ${res.status}`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}
