// Authenticated, passphrase-based file encryption for the my123pan carrier.
// Format is self-contained and deliberately has NO outer magic visible once
// embedded in the stego container: the magic lives inside the hidden payload.
import crypto from "node:crypto";
import zlib from "node:zlib";

export const ENC_MAGIC = Buffer.from("M123PAN1", "ascii"); // 8 bytes
const VERSION = 1;
const FLAG_DEFLATE = 0x01;
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const PREFIX_LEN = ENC_MAGIC.length + 1 + 1 + 2 + SALT_LEN + IV_LEN; // 40 bytes
const SCRYPT_N = 1 << 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;

function deriveKey(passphrase, salt, n = SCRYPT_N) {
  const pass = typeof passphrase === "string" ? Buffer.from(passphrase, "utf8") : passphrase;
  if (!pass || pass.length === 0) throw new Error("passphrase must not be empty");
  return crypto.scryptSync(pass, salt, 32, {
    N: n,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 128 * 1024 * 1024,
  });
}

/**
 * Encrypt arbitrary bytes with AES-256-GCM (scrypt-derived key).
 * @param {Buffer} plaintext
 * @param {string|Buffer} passphrase
 * @param {{compress?: boolean, scryptN?: number, flags?: number}} [opts]
 * @returns {Buffer}
 */
export function encryptBuffer(plaintext, passphrase, opts = {}) {
  if (!Buffer.isBuffer(plaintext)) plaintext = Buffer.from(plaintext);
  const compress = opts.compress !== false;
  let body = plaintext;
  let flags = opts.flags ?? 0;
  if (compress) {
    const deflated = zlib.deflateRawSync(plaintext, { level: 9 });
    if (deflated.length < plaintext.length) {
      body = deflated;
      flags |= FLAG_DEFLATE;
    }
  }
  flags &= 0xff;

  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = deriveKey(passphrase, salt, opts.scryptN ?? SCRYPT_N);

  const header = Buffer.alloc(PREFIX_LEN);
  let off = 0;
  ENC_MAGIC.copy(header, off); off += ENC_MAGIC.length;
  header.writeUInt8(VERSION, off++);
  header.writeUInt8(flags, off++);
  header.writeUInt16BE(0, off); off += 2; // reserved
  salt.copy(header, off); off += SALT_LEN;
  iv.copy(header, off); off += IV_LEN;

  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(header);
  const ciphertext = Buffer.concat([cipher.update(body), cipher.final()]);
  const tag = cipher.getAuthTag(); // 16 bytes

  return Buffer.concat([header, tag, ciphertext]);
}

/**
 * Decrypt a buffer produced by encryptBuffer.
 * Throws on wrong passphrase, truncation, or tampering.
 * @param {Buffer} container
 * @param {string|Buffer} passphrase
 * @param {{scryptN?: number}} [opts]
 * @returns {Buffer}
 */
export function decryptBuffer(container, passphrase, opts = {}) {
  if (!Buffer.isBuffer(container)) container = Buffer.from(container);
  if (container.length < PREFIX_LEN + TAG_LEN) throw new Error("encrypted payload too short");
  if (!container.subarray(0, ENC_MAGIC.length).equals(ENC_MAGIC)) {
    throw new Error("bad encrypted payload magic");
  }
  let off = ENC_MAGIC.length;
  const version = container.readUInt8(off++);
  if (version !== VERSION) throw new Error(`unsupported payload version: ${version}`);
  const flags = container.readUInt8(off++);
  off += 2; // reserved
  const salt = container.subarray(off, off + SALT_LEN); off += SALT_LEN;
  const iv = container.subarray(off, off + IV_LEN); off += IV_LEN;
  const header = container.subarray(0, PREFIX_LEN);
  const tag = container.subarray(PREFIX_LEN, PREFIX_LEN + TAG_LEN);
  const ciphertext = container.subarray(PREFIX_LEN + TAG_LEN);
  if (ciphertext.length === 0) throw new Error("encrypted payload has no ciphertext");

  const key = deriveKey(passphrase, salt, opts.scryptN ?? SCRYPT_N);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  let body;
  try {
    body = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (err) {
    throw new Error("decryption failed (wrong passphrase or corrupted payload)");
  }
  if (flags & FLAG_DEFLATE) {
    body = zlib.inflateRawSync(body);
  }
  return body;
}

export function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function md5Hex(buf) {
  return crypto.createHash("md5").update(buf).digest("hex");
}
