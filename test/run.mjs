// Integration tests for the pack/unpack core and the localhost bridge.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { pack, unpack } from "../src/pack.mjs";
import { startBridgeServer, bridgeRequest } from "../src/bridge.mjs";

function randomBytes(n) { return crypto.randomBytes(n); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function testPack() {
  console.log("test: pack/unpack");
  const data = randomBytes(128 * 1024 + 7);
  const passphrase = "correct horse battery staple";
  const packed = pack({ data, passphrase, width: 1024, height: 720, bits: 1, scryptN: 1 << 14 });
  assert.equal(packed.png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.ok(packed.stats.outputBytes > packed.stats.ciphertextBytes);
  const unpacked = unpack({ png: packed.png, passphrase, bits: 1, scryptN: 1 << 14 });
  assert.ok(unpacked.data.equals(data));
  assert.throws(() => unpack({ png: packed.png, passphrase: "wrong", bits: 1, scryptN: 1 << 14 }));
  // bits=2 gives twice the capacity and round-trips too
  const data2 = randomBytes(200 * 1024);
  const packed2 = pack({ data: data2, passphrase, width: 1024, height: 720, bits: 2, scryptN: 1 << 14 });
  const unpacked2 = unpack({ png: packed2.png, passphrase, bits: 2, scryptN: 1 << 14 });
  assert.ok(unpacked2.data.equals(data2));
  console.log("  ok");
}

async function testBridge() {
  console.log("test: bridge upload/download/list");
  const token = "test-token-" + randomBytes(8).toString("hex");
  const srv = await startBridgeServer({ port: 0, host: "127.0.0.1", token });
  const baseUrl = srv.url;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "my123pan-test-"));
  let stop = false;
  const seen = [];

  // Fake extension: long-poll /v1/next and service commands.
  const fakeExtension = (async () => {
    while (!stop) {
      const r = await fetch(`${baseUrl}/v1/next?token=${encodeURIComponent(token)}&wait=2`);
      const j = await r.json();
      if (!j.command) continue;
      const cmd = j.command;
      seen.push(cmd.action);
      try {
        let result;
        if (cmd.action === "upload") {
          const br = await fetch(cmd.blobUrl);
          const buf = Buffer.from(await br.arrayBuffer());
          assert.equal(buf.length, cmd.size);
          result = { fileId: 424242, parts: Math.ceil(buf.length / 1048576), bytes: buf.length };
        } else if (cmd.action === "download") {
          const payload = Buffer.from("downloaded bytes from fake 123pan: " + "x".repeat(1000));
          const up = await fetch(cmd.blobUploadUrl, { method: "POST", body: payload });
          assert.ok(up.ok);
          result = { fileId: cmd.fileId, fileName: "fake.png", bytes: payload.length };
        } else if (cmd.action === "list") {
          result = { code: 0, data: { InfoList: [{ FileId: 7, FileName: "cover.png", Size: 123, Type: 0 }] } };
        } else if (cmd.action === "ping") {
          result = { pong: true };
        } else {
          throw new Error("unknown");
        }
        await fetch(`${baseUrl}/v1/result?token=${encodeURIComponent(token)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: cmd.id, ok: true, result }),
        });
      } catch (e) {
        await fetch(`${baseUrl}/v1/result?token=${encodeURIComponent(token)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: cmd.id, ok: false, error: e?.message || String(e) }),
        });
      }
    }
  })();

  try {
    const upFile = path.join(tmp, "secret.png");
    const upData = randomBytes(300 * 1024 + 3);
    fs.writeFileSync(upFile, upData);
    const upRes = await bridgeRequest({
      baseUrl, token, path: "/api/command", method: "POST",
      body: { action: "upload", filePath: upFile, remoteName: "cover.png", parentFileID: 0 },
    });
    assert.equal(upRes.ok, true);
    assert.equal(upRes.result.fileId, 424242);

    const dlPath = path.join(tmp, "out", "restored.bin");
    const dlRes = await bridgeRequest({
      baseUrl, token, path: "/api/command", method: "POST",
      body: { action: "download", fileId: 7, savePath: dlPath, meta: { etag: "aa", s3KeyFlag: "k", type: 0, fileName: "cover.png", size: 123 } },
    });
    assert.equal(dlRes.ok, true);
    const dlData = fs.readFileSync(dlPath);
    assert.equal(dlRes.bytes, dlData.length);
    assert.ok(dlData.toString().startsWith("downloaded bytes from fake 123pan:"));

    const listRes = await bridgeRequest({
      baseUrl, token, path: "/api/command", method: "POST", body: { action: "list", parentFileID: 0 },
    });
    assert.equal(listRes.result.data.InfoList[0].FileName, "cover.png");

    const pingRes = await bridgeRequest({
      baseUrl, token, path: "/api/command", method: "POST", body: { action: "ping" },
    });
    assert.equal(pingRes.result.pong, true);

    const st = await bridgeRequest({ baseUrl, token, path: "/api/status" });
    assert.equal(st.ok, true);
    assert.equal(st.extensionConnected, true);

    // wrong token is rejected
    await assert.rejects(
      () => bridgeRequest({ baseUrl, token: "wrong", path: "/api/status" }),
      /unauthorized|HTTP 401/
    );
    console.log("  ok:", seen.join(", "));
  } finally {
    stop = true;
    await sleep(50);
    await srv.close();
    await fakeExtension.catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

await testPack();
await testBridge();
console.log("all tests passed");
