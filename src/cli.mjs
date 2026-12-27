#!/usr/bin/env node
// my123pan command line: pack/unpack encrypted PNG carriers and talk to the
// Firefox extension through the localhost bridge.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pack, unpack } from "./pack.mjs";
import { decryptBuffer, sha256Hex } from "./crypto.mjs";
import { extractFromPng, carrierCapacityBytes } from "./carrier.mjs";
import { startBridgeServer, bridgeRequest } from "./bridge.mjs";
import { readBridgeConfig, loadOrCreateBridgeConfig, bridgeConfigPath } from "./config.mjs";

const HELP = `my123pan

Usage:
  my123pan pack <input> -o <out.png> [options]
  my123pan unpack <in.png> -o <out> [options]
  my123pan selftest
  my123pan bridge [--port 8787] [--new-token]
  my123pan status [--bridge URL] [--token TOKEN]
  my123pan ping
  my123pan upload <file> [--name remote.png] [--parent 0] [--duplicate 1|2]
  my123pan download <fileId> -o <out.png> [--etag E --s3key K --type T --file-name N --size S]
  my123pan list [--parent 0] [--limit 100] [--all] [--recursive]
                [--trashed] [--search TEXT] [--next N] [--page N]
                [--order-by update_time|file_name|size] [--order-direction desc|asc] [--json]
  my123pan mkdir <name> [--parent 0]
  my123pan rename <fileId> <newName>
  my123pan move <fileId...> --to <parentFileId>
  my123pan trash <fileId...>        move to recycle bin
  my123pan restore <fileId...>      restore from recycle bin
  my123pan delete <fileId...>       permanently delete (must be in recycle bin)
  my123pan info <fileId...> [--json]
  my123pan api <GET|POST> <api-path> [--query k=v ...] [--body '<json>'] [--json]

Encryption / carrier options:
  -p, --pass <passphrase>       Passphrase (or env MY123PAN_PASS / --pass-file FILE)
  --pass-file <file>            Read passphrase from file (first line, trimmed)
  --cover <cover.png>           Use an existing RGB/RGBA 8-bit PNG as carrier
  --width <px> --height <px>    Generated cover dimensions (default 1920x1080)
  --bits <1..4>                 LSBs per RGB channel (default 1; 2 increases capacity)
  --seed <int>                  Generated cover seed
  --no-compress                 Skip deflate before encryption
  --scrypt-n <int>              scrypt N (power of two; default 32768)

Bridge commands accept --bridge <url> and --token <token>; otherwise they use
~/.config/my123pan/bridge.json written by "my123pan bridge".
`;

function parseArgv(argv) {
  const positional = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { positional.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      let key, val;
      if (eq !== -1) { key = a.slice(2, eq); val = a.slice(eq + 1); }
      else {
        key = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) { val = next; i++; }
        else val = true;
      }
      opts[key] = val;
    } else if (a.startsWith("-") && a.length > 1) {
      const key = a.slice(1);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) { opts[key] = next; i++; }
      else opts[key] = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, opts };
}

function opt(opts, ...names) {
  for (const n of names) if (opts[n] !== undefined) return opts[n];
  return undefined;
}

function getPassphrase(opts) {
  let pass = opt(opts, "pass", "p");
  if (pass === undefined) {
    const file = opts["pass-file"];
    if (file) pass = fs.readFileSync(String(file), "utf8").split(/\r?\n/)[0];
  }
  if (pass === undefined && process.env.MY123PAN_PASS) pass = process.env.MY123PAN_PASS;
  if (pass === undefined) throw new Error("passphrase required: use --pass, --pass-file, or MY123PAN_PASS");
  if (typeof pass !== "string" || pass.length === 0) throw new Error("empty passphrase");
  return pass;
}

function num(v, dflt) {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${v}`);
  return n;
}

function human(n) {
  const units = ["B", "KiB", "MiB", "GiB"];
  let i = 0; let x = n;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; }
  return i === 0 ? `${n} ${units[0]}` : `${x.toFixed(2)} ${units[i]}`;
}

function printStats(prefix, stats) {
  for (const [k, v] of Object.entries(stats)) {
    if (typeof v === "number" && k.toLowerCase().includes("bytes")) console.log(`${prefix}${k}: ${v} (${human(v)})`);
    else if (typeof v === "number") console.log(`${prefix}${k}: ${Number.isInteger(v) ? v : v.toFixed(3)}`);
    else console.log(`${prefix}${k}: ${v}`);
  }
}

function shannonEntropy(buf) {
  if (!buf.length) return 0;
  const counts = new Uint32Array(256);
  for (const b of buf) counts[b]++;
  let h = 0;
  for (const c of counts) if (c) { const p = c / buf.length; h -= p * Math.log2(p); }
  return h;
}

function cmdPack(positional, opts) {
  if (positional.length < 1) throw new Error("pack needs an input file");
  const inputPath = positional[0];
  const outPath = opt(opts, "o", "out");
  if (!outPath) throw new Error("pack needs -o <out.png>");
  const data = fs.readFileSync(inputPath);
  const passphrase = getPassphrase(opts);
  const coverPath = opts.cover;
  const coverPng = coverPath ? fs.readFileSync(String(coverPath)) : undefined;
  const bits = num(opt(opts, "bits"), 1);
  const width = num(opt(opts, "width"), 1920);
  const height = num(opt(opts, "height"), 1080);
  const seed = opt(opts, "seed") !== undefined ? num(opts.seed, undefined) : undefined;
  const scryptN = opt(opts, "scrypt-n") !== undefined ? num(opts["scrypt-n"], 32768) : undefined;
  const res = pack({
    data, passphrase, coverPng, width, height, bits,
    compress: !opts["no-compress"], seed, scryptN,
  });
  fs.mkdirSync(path.dirname(path.resolve(String(outPath))), { recursive: true });
  fs.writeFileSync(String(outPath), res.png);
  console.log(`wrote ${outPath}`);
  printStats("  ", res.stats);
}

function cmdUnpack(positional, opts) {
  if (positional.length < 1) throw new Error("unpack needs an input PNG");
  const outPath = opt(opts, "o", "out");
  if (!outPath) throw new Error("unpack needs -o <out>");
  const png = fs.readFileSync(positional[0]);
  const passphrase = getPassphrase(opts);
  const bits = num(opt(opts, "bits"), 1);
  const scryptN = opt(opts, "scrypt-n") !== undefined ? num(opts["scrypt-n"], 32768) : undefined;
  const res = unpack({ png, passphrase, bits, scryptN });
  fs.mkdirSync(path.dirname(path.resolve(String(outPath))), { recursive: true });
  fs.writeFileSync(String(outPath), res.data);
  console.log(`wrote ${outPath}`);
  printStats("  ", res.stats);
}

async function cmdSelftest() {
  console.log("selftest: pack/unpack round-trip with generated cover");
  const { randomBytes } = await import("node:crypto");
  const data = randomBytes(256 * 1024 + 137);
  const passphrase = "correct horse battery staple 123";
  const t0 = Date.now();
  const packed = pack({ data, passphrase, width: 1280, height: 720, bits: 1, scryptN: 1 << 14 });
  console.log(`packed=${packed.png.length} bytes in ${Date.now() - t0} ms, capacity=${packed.stats.capacityBytes} bytes, used=${(packed.stats.usedRatio * 100).toFixed(1)}%`);
  console.log(`outer PNG magic ok=${packed.png.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"}, outer byte entropy=${shannonEntropy(packed.png).toFixed(3)} bits/byte`);
  const unpacked = unpack({ png: packed.png, passphrase, bits: 1, scryptN: 1 << 14 });
  if (!unpacked.data.equals(data)) throw new Error("round-trip data mismatch");
  console.log(`round-trip ok: sha256=${sha256Hex(unpacked.data)}`);
  let wrongPassRejected = false;
  try { unpack({ png: packed.png, passphrase: "wrong passphrase", bits: 1, scryptN: 1 << 14 }); }
  catch { wrongPassRejected = true; }
  if (!wrongPassRejected) throw new Error("wrong passphrase was not rejected");
  console.log("wrong passphrase rejected ok");
  // corruption / carrier sanity
  const flipped = Buffer.from(packed.png);
  flipped[200] ^= 0x01;
  let corruptRejected = false;
  try { unpack({ png: flipped, passphrase, bits: 1, scryptN: 1 << 14 }); } catch { corruptRejected = true; }
  console.log(`corrupted carrier rejected: ${corruptRejected}`);
  console.log(`capacity @1920x1080 bits=1: ${carrierCapacityBytes({ width: 1920, height: 1080, bits: 1 })} bytes`);
  console.log(`capacity @3840x2160 bits=1: ${carrierCapacityBytes({ width: 3840, height: 2160, bits: 1 })} bytes`);
  console.log("selftest OK");
}

function resolveBridge(opts) {
  const cfg = readBridgeConfig() || {};
  const baseUrl = String(opt(opts, "bridge") || cfg.url || "http://127.0.0.1:8787").replace(/\/$/, "");
  const token = String(opt(opts, "token") || cfg.token || "");
  if (!token) throw new Error("bridge token missing: run 'my123pan bridge' and load the extension, or pass --token");
  return { baseUrl, token };
}

async function cmdBridge(positional, opts) {
  const port = num(opt(opts, "port"), Number(process.env.MY123PAN_PORT || 8787));
  const cfg = loadOrCreateBridgeConfig({ port, rotateToken: Boolean(opts["new-token"]) });
  const srv = await startBridgeServer({ port: cfg.port, host: "127.0.0.1", token: cfg.token });
  console.log("my123pan bridge listening");
  console.log(`  URL:   ${srv.url}`);
  console.log(`  Token: ${cfg.token}`);
  console.log("Paste both into the Firefox extension popup, then keep this process running.");
  console.log("Config:", bridgeConfigPath());
  const shutdown = async () => { try { await srv.close(); } catch {} process.exit(0); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function cmdStatus(opts) {
  const { baseUrl, token } = resolveBridge(opts);
  const r = await bridgeRequest({ baseUrl, token, path: "/api/status" });
  console.log(JSON.stringify(r, null, 2));
}

async function cmdPing(opts) {
  const { baseUrl, token } = resolveBridge(opts);
  const r = await bridgeRequest({ baseUrl, token, path: "/api/command", method: "POST", body: { action: "ping", timeoutMs: 30000 }, timeoutMs: 40000 });
  console.log(JSON.stringify(r, null, 2));
}

async function cmdCommand(body, opts, defaultTimeout = 120000) {
  const { baseUrl, token } = resolveBridge(opts);
  const timeoutMs = opt(opts, "timeout") !== undefined ? num(opts.timeout, defaultTimeout) : defaultTimeout;
  body.timeoutMs = timeoutMs;
  return await bridgeRequest({ baseUrl, token, path: "/api/command", method: "POST", body, timeoutMs: timeoutMs + 10000 });
}

function parseIds(positional, what) {
  if (positional.length < 1) throw new Error(`${what} needs at least one fileId`);
  return positional.map((s) => {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`invalid fileId: ${s}`);
    return n;
  });
}

async function cmdUpload(positional, opts) {
  if (positional.length < 1) throw new Error("upload needs a file");
  const filePath = path.resolve(positional[0]);
  const body = {
    action: "upload",
    filePath,
    remoteName: opt(opts, "name", "remote-name") || path.basename(filePath),
    parentFileId: num(opt(opts, "parent"), 0),
  };
  if (opts.duplicate !== undefined) body.duplicate = num(opts.duplicate, 1);
  console.log(`enqueue upload ${filePath} -> 123pan as ${body.remoteName} ...`);
  const r = await cmdCommand(body, opts, 300000);
  console.log(JSON.stringify(r, null, 2));
}

async function cmdDownload(positional, opts) {
  if (positional.length < 1) throw new Error("download needs a fileId");
  const outPath = opt(opts, "o", "out");
  if (!outPath) throw new Error("download needs -o <out>");
  const { baseUrl, token } = resolveBridge(opts);
  const meta = {};
  if (opts.etag !== undefined) meta.etag = String(opts.etag);
  if (opts.s3key !== undefined) meta.s3KeyFlag = String(opts.s3key);
  if (opts.type !== undefined) meta.type = Number(opts.type);
  if (opts["file-name"] !== undefined) meta.fileName = String(opts["file-name"]);
  if (opts.size !== undefined) meta.size = Number(opts.size);
  const body = {
    action: "download",
    fileId: Number(positional[0]),
    savePath: path.resolve(String(outPath)),
    meta: Object.keys(meta).length ? meta : null,
    timeoutMs: opt(opts, "timeout") !== undefined ? num(opts.timeout, 300000) : undefined,
  };
  console.log(`enqueue download fileId=${body.fileId} -> ${body.savePath} ...`);
  const r = await bridgeRequest({ baseUrl, token, path: "/api/command", method: "POST", body, timeoutMs: (body.timeoutMs || 300000) + 10000 });
  console.log(JSON.stringify(r, null, 2));
}

async function fetchListPage(opts, { parentFileId, next, page, trashed, search, limit, orderBy, orderDirection }) {
  const body = {
    action: "list",
    parentFileId,
    limit: limit ?? 100,
    next: next ?? 0,
    page: page ?? 1,
    trashed: Boolean(trashed),
  };
  if (search) body.search = search;
  if (orderBy) body.orderBy = orderBy;
  if (orderDirection) body.orderDirection = orderDirection;
  const r = await cmdCommand(body, opts, 120000);
  const result = r.result || {};
  const data = result.data || result;
  return { result, data, list: Array.isArray(data.InfoList) ? data.InfoList : [] };
}

function printFileRow(f, depth = 0) {
  const id = f.FileId ?? "?";
  const name = f.FileName ?? "?";
  const size = f.Size ?? 0;
  const isDir = Number(f.Type) === 1;
  const kind = isDir ? "dir" : "file";
  const updated = f.UpdateAt ? String(f.UpdateAt).replace("T", " ").slice(0, 19) : "";
  console.log(`${"  ".repeat(depth)}${id}\t${kind}\t${isDir ? "-" : human(Number(size) || 0)}\t${updated}\t${name}${f.Trashed ? "\t[trashed]" : ""}`);
}

async function listAllPages(opts, base, maxPages = 500) {
  const out = [];
  let next = base.next ?? 0;
  let page = base.page ?? 1;
  for (let i = 0; i < maxPages; i++) {
    const { data, list } = await fetchListPage(opts, { ...base, next, page });
    out.push(...list);
    const nextCursor = data.Next ?? data.next;
    if (!list.length) break;
    if (nextCursor === undefined || nextCursor === null) break;
    const cur = String(nextCursor);
    if (cur === "-1" || cur === "" || cur === String(next)) break;
    next = nextCursor;
    page++;
  }
  return out;
}

async function cmdList(positional, opts) {
  const wantAll = Boolean(opts.all);
  const recursive = Boolean(opts.recursive);
  const base = {
    parentFileId: num(opt(opts, "parent"), 0),
    limit: num(opt(opts, "limit"), 100),
    next: opt(opts, "next") !== undefined ? num(opts.next, 0) : 0,
    page: num(opt(opts, "page"), 1),
    trashed: Boolean(opts.trashed),
    search: opt(opts, "search", "s") !== undefined ? String(opt(opts, "search", "s")) : "",
    orderBy: opts["order-by"] !== undefined ? String(opts["order-by"]) : undefined,
    orderDirection: opts["order-direction"] !== undefined ? String(opts["order-direction"]) : undefined,
  };
  if (opts.json && !wantAll && !recursive) {
    const { result } = await fetchListPage(opts, base);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (!wantAll && !recursive) {
    const { list, data } = await fetchListPage(opts, base);
    for (const f of list) printFileRow(f);
    if (data.Next !== undefined) console.error(`# next=${data.Next} total=${data.Total ?? "?"} count=${list.length}`);
    return;
  }
  if (!recursive) {
    const list = await listAllPages(opts, base);
    if (opts.json) { console.log(JSON.stringify(list, null, 2)); return; }
    for (const f of list) printFileRow(f);
    console.error(`# ${list.length} entries`);
    return;
  }
  // Recursive BFS over folders. Each emitted entry carries its parent chain in `_path`.
  const all = [];
  const queue = [{ id: base.parentFileId, depth: 0, prefix: "" }];
  const visited = new Set();
  while (queue.length) {
    const cur = queue.shift();
    if (visited.has(cur.id)) continue;
    visited.add(cur.id);
    const list = await listAllPages(opts, { ...base, parentFileId: cur.id, next: 0, page: 1 });
    for (const f of list) {
      const rel = cur.prefix ? `${cur.prefix}/${f.FileName}` : `/${f.FileName}`;
      const entry = { ...f, _path: rel, _depth: cur.depth };
      all.push(entry);
      if (Number(f.Type) === 1 && !f.Trashed) queue.push({ id: f.FileId, depth: cur.depth + 1, prefix: rel });
    }
  }
  if (opts.json) { console.log(JSON.stringify(all, null, 2)); return; }
  for (const f of all) printFileRow(f, f._depth);
  console.error(`# ${all.length} entries (recursive)`);
}

async function cmdMkdir(positional, opts) {
  if (positional.length < 1) throw new Error("mkdir needs a folder name");
  const body = {
    action: "mkdir",
    name: positional.join(" "),
    parentFileId: num(opt(opts, "parent"), 0),
  };
  const r = await cmdCommand(body, opts, 60000);
  console.log(JSON.stringify(r.result, null, 2));
}

async function cmdRename(positional, opts) {
  if (positional.length < 2) throw new Error("rename needs <fileId> <newName>");
  const [fileId] = parseIds([positional[0]], "rename");
  const body = { action: "rename", fileId, name: positional.slice(1).join(" ") };
  const r = await cmdCommand(body, opts, 60000);
  console.log(JSON.stringify(r.result, null, 2));
}

async function cmdMove(positional, opts) {
  const ids = parseIds(positional, "move");
  const to = opt(opts, "to", "parent");
  if (to === undefined) throw new Error("move needs --to <parentFileId>");
  const body = { action: "move", fileIds: ids, parentFileId: num(to, 0) };
  const r = await cmdCommand(body, opts, 60000);
  console.log(JSON.stringify(r.result, null, 2));
}

async function cmdTrashLike(action, positional, opts, time = 60000) {
  const ids = parseIds(positional, action);
  const r = await cmdCommand({ action, fileIds: ids }, opts, time);
  console.log(JSON.stringify(r.result, null, 2));
}

async function cmdInfo(positional, opts) {
  const ids = parseIds(positional, "info");
  const r = await cmdCommand({ action: "info", fileIds: ids }, opts, 60000);
  const result = r.result || {};
  if (opts.json) { console.log(JSON.stringify(result, null, 2)); return; }
  const list = result.data?.infoList || result.data?.InfoList || [];
  if (!Array.isArray(list) || !list.length) { console.log(JSON.stringify(result, null, 2)); return; }
  for (const f of list) {
    const size = f.Size ?? f.size ?? 0;
    console.log(JSON.stringify({
      FileId: f.FileId, FileName: f.FileName, Type: f.Type, Size: f.Size ?? size,
      Etag: f.Etag, S3KeyFlag: f.S3KeyFlag, ParentFileId: f.ParentFileId,
      Trashed: f.Trashed, UpdateAt: f.UpdateAt,
    }));
  }
}

async function cmdApi(positional, opts) {
  if (positional.length < 2) throw new Error("api needs <method> <api-path>");
  const { baseUrl, token } = resolveBridge(opts);
  const query = {};
  const rawQuery = opts.query === undefined ? [] : [].concat(opts.query);
  for (const q of rawQuery) {
    for (const pair of String(q).split("&")) {
      if (!pair) continue;
      const i = pair.indexOf("=");
      if (i === -1) query[pair] = "";
      else query[pair.slice(0, i)] = pair.slice(i + 1);
    }
  }
  const body = opts.body !== undefined ? JSON.parse(String(opts.body)) : undefined;
  const r = await bridgeRequest({
    baseUrl, token, path: "/api/command", method: "POST",
    body: { action: "api", method: positional[0], path: positional[1], query, body, timeoutMs: 60000 },
    timeoutMs: 70000,
  });
  console.log(JSON.stringify(r.result, null, 2));
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h") {
    console.log(HELP); return;
  }
  const cmd = argv[0];
  const { positional, opts } = parseArgv(argv.slice(1));
  switch (cmd) {
    case "pack": cmdPack(positional, opts); break;
    case "unpack": cmdUnpack(positional, opts); break;
    case "selftest": await cmdSelftest(); break;
    case "bridge": await cmdBridge(positional, opts); break;
    case "status": await cmdStatus(opts); break;
    case "ping": await cmdPing(opts); break;
    case "upload": await cmdUpload(positional, opts); break;
    case "download": await cmdDownload(positional, opts); break;
    case "list": await cmdList(positional, opts); break;
    case "mkdir": await cmdMkdir(positional, opts); break;
    case "rename": await cmdRename(positional, opts); break;
    case "move": await cmdMove(positional, opts); break;
    case "trash": await cmdTrashLike("trash", positional, opts); break;
    case "restore": await cmdTrashLike("restore", positional, opts); break;
    case "delete": await cmdTrashLike("delete", positional, opts); break;
    case "info": await cmdInfo(positional, opts); break;
    case "api": await cmdApi(positional, opts); break;
    default: throw new Error(`unknown command: ${cmd}\n\n${HELP}`);
  }
}

main().catch((err) => {
  console.error("error:", err?.message || err);
  process.exit(1);
});
