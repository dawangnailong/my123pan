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
  my123pan upload <file> [--name remote.png] [--parent 0]
  my123pan download <fileId> -o <out.png> [--etag E --s3key K --type T --file-name N --size S]
  my123pan list [--parent 0] [--limit 100] [--json]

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

async function cmdUpload(positional, opts) {
  if (positional.length < 1) throw new Error("upload needs a file");
  const { baseUrl, token } = resolveBridge(opts);
  const filePath = path.resolve(positional[0]);
  const body = {
    action: "upload",
    filePath,
    remoteName: opt(opts, "name", "remote-name") || path.basename(filePath),
    parentFileID: num(opt(opts, "parent"), 0),
    timeoutMs: opt(opts, "timeout") !== undefined ? num(opts.timeout, 300000) : undefined,
  };
  console.log(`enqueue upload ${filePath} -> 123pan as ${body.remoteName} ...`);
  const r = await bridgeRequest({ baseUrl, token, path: "/api/command", method: "POST", body, timeoutMs: (body.timeoutMs || 300000) + 10000 });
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

async function cmdList(positional, opts) {
  const { baseUrl, token } = resolveBridge(opts);
  const body = {
    action: "list",
    parentFileID: num(opt(opts, "parent"), 0),
    limit: num(opt(opts, "limit"), 100),
    timeoutMs: opt(opts, "timeout") !== undefined ? num(opts.timeout, 120000) : undefined,
  };
  const r = await bridgeRequest({ baseUrl, token, path: "/api/command", method: "POST", body, timeoutMs: (body.timeoutMs || 120000) + 10000 });
  if (opts.json) { console.log(JSON.stringify(r.result, null, 2)); return; }
  const result = r.result || {};
  const data = result.data || result;
  const list = data.InfoList || data.infoList || data.list || [];
  if (!Array.isArray(list)) { console.log(JSON.stringify(result, null, 2)); return; }
  for (const f of list) {
    const id = f.FileId ?? f.fileId ?? "?";
    const name = f.FileName ?? f.fileName ?? "?";
    const size = f.Size ?? f.size ?? "?";
    const type = f.Type ?? f.type ?? "?";
    console.log(`${id}\t${type}\t${size}\t${name}`);
  }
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
    default: throw new Error(`unknown command: ${cmd}\n\n${HELP}`);
  }
}

main().catch((err) => {
  console.error("error:", err?.message || err);
  process.exit(1);
});
