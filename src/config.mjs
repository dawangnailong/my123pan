import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export function configDir() {
  return process.env.MY123PAN_CONFIG_DIR || path.join(os.homedir(), ".config", "my123pan");
}

export function bridgeConfigPath() {
  return path.join(configDir(), "bridge.json");
}

export function ensureConfigDir() {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function readBridgeConfig() {
  try {
    return JSON.parse(fs.readFileSync(bridgeConfigPath(), "utf8"));
  } catch {
    return null;
  }
}

export function writeBridgeConfig(cfg) {
  ensureConfigDir();
  const p = bridgeConfigPath();
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch {}
  return p;
}

export function loadOrCreateBridgeConfig({ port = 8787, rotateToken = false } = {}) {
  const existing = readBridgeConfig();
  const token = !rotateToken && existing?.token ? existing.token : crypto.randomBytes(24).toString("hex");
  const cfg = {
    host: "127.0.0.1",
    port: existing?.port && !process.env.MY123PAN_PORT ? existing.port : port,
    token,
    url: `http://127.0.0.1:${existing?.port && !process.env.MY123PAN_PORT ? existing.port : port}`,
  };
  writeBridgeConfig(cfg);
  return cfg;
}
