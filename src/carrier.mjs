// Steganographic carrier: hides an arbitrary payload (normally an encrypted
// blob) in the least-significant bits of the RGB channels of a PNG image.
//
// The framing layout is:
//   [0..3]   magic  "MPS1"
//   [4]      version (1)
//   [5]      bits per channel (1..4)
//   [6..7]   reserved
//   [8..11]  payload length, uint32 big-endian
//   [12..]   payload
//   [...+8]  first 8 bytes of SHA-256(payload)
//
// Channel slots are visited through a stride coprime with the number of RGB
// channel slots, so the payload is spread across the whole image instead of
// living in the first N pixels. This is still a bare LSB scheme: it is meant
// to look like a normal PNG to simple file/entropy scanners, not to defeat a
// dedicated steganalysis model.
import crypto from "node:crypto";
import { decodePng, encodePng } from "./png.mjs";

export const FRAME_MAGIC = Buffer.from("MPS1", "ascii");
export const FRAME_VERSION = 1;
export const FRAME_HEADER_LEN = 12;
export const FRAME_CHECK_LEN = 8;
export const MAX_SLOTS = 80_000_000;

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

function chooseStride(totalSlots) {
  let s = 65537;
  if (totalSlots > s) s = 65537;
  else s = 1;
  s %= totalSlots;
  if (s === 0) s = 1;
  while (gcd(s, totalSlots) !== 1) s = (s + 1) % totalSlots || 1;
  return s;
}

function rgbSlots(img) {
  const { width, height, channels } = img;
  const totalSlots = width * height * 3;
  if (totalSlots > MAX_SLOTS) throw new Error(`image too large for this carrier (${width}x${height})`);
  return { totalSlots, channels, stride: chooseStride(totalSlots) };
}

function channelIndexForSlot(img, slot, stride) {
  const pos = (slot * stride) % img.totalSlots;
  const pixel = Math.floor(pos / 3);
  const component = pos % 3; // 0=R, 1=G, 2=B (never alpha)
  return pixel * img.channels + component;
}

function makeFrame(payload, bits) {
  if (!Buffer.isBuffer(payload)) payload = Buffer.from(payload);
  if (payload.length > 0xffffffff) throw new Error("payload too large for frame format");
  const header = Buffer.alloc(FRAME_HEADER_LEN);
  FRAME_MAGIC.copy(header, 0);
  header.writeUInt8(FRAME_VERSION, 4);
  header.writeUInt8(bits, 5);
  header.writeUInt16BE(0, 6);
  header.writeUInt32BE(payload.length, 8);
  const checksum = crypto.createHash("sha256").update(payload).digest().subarray(0, FRAME_CHECK_LEN);
  return Buffer.concat([header, payload, checksum]);
}

export function carrierCapacityBytes({ width, height, bits = 1 }) {
  if (!Number.isInteger(bits) || bits < 1 || bits > 4) throw new Error("bits per channel must be 1..4");
  const totalSlots = width * height * 3;
  const capacityBytes = Math.floor((totalSlots * bits) / 8);
  return Math.max(0, capacityBytes - FRAME_HEADER_LEN - FRAME_CHECK_LEN);
}

/**
 * Embed a payload into a PNG cover.
 * @param {{coverPng:Buffer, payload:Buffer, bits?:number}} args
 * @returns {{png:Buffer, width:number, height:number, bits:number, frameBytes:number, capacityBytes:number, usedRatio:number}}
 */
export function embedInPng({ coverPng, payload, bits = 1 }) {
  if (!Number.isInteger(bits) || bits < 1 || bits > 4) throw new Error("bits per channel must be 1..4");
  const img = decodePng(coverPng);
  img.totalSlots = img.width * img.height * 3;
  if (img.totalSlots > MAX_SLOTS) throw new Error("cover image too large");
  const { channels, stride } = rgbSlots(img);
  img.channels = channels;
  const totalCapacityBytes = Math.floor((img.totalSlots * bits) / 8);
  const frame = makeFrame(payload, bits);
  if (frame.length > totalCapacityBytes) {
    const needPx = Math.ceil(((frame.length * 8) / bits) / 3);
    throw new Error(
      `cover too small: frame needs ${frame.length} bytes, capacity is ${totalCapacityBytes} bytes ` +
      `(increase cover to at least ~${needPx} RGB pixels or raise --bits)`
    );
  }
  const data = img.data;
  const mask = (1 << bits) - 1;
  const totalBits = frame.length * 8;
  const slotsNeeded = Math.ceil(totalBits / bits);
  for (let slot = 0; slot < slotsNeeded; slot++) {
    let value = 0;
    for (let k = 0; k < bits; k++) {
      const bitIndex = slot * bits + k;
      const bit = bitIndex < totalBits ? ((frame[bitIndex >> 3] >> (bitIndex & 7)) & 1) : 0;
      value |= bit << k;
    }
    const ci = channelIndexForSlot(img, slot, stride);
    data[ci] = (data[ci] & ~mask) | value;
  }
  const out = encodePng({ width: img.width, height: img.height, channels: img.channels, data });
  return {
    png: out,
    width: img.width,
    height: img.height,
    bits,
    frameBytes: frame.length,
    capacityBytes: totalCapacityBytes,
    usedRatio: frame.length / totalCapacityBytes,
  };
}

/**
 * Extract the payload from a PNG produced by embedInPng.
 * @param {{png:Buffer, bits?:number}} args
 * @returns {{payload:Buffer, frameBytes:number, header:{version:number,bits:number,length:number}, width:number,height:number}}
 */
export function extractFromPng({ png, bits = 1 }) {
  if (!Number.isInteger(bits) || bits < 1 || bits > 4) throw new Error("bits per channel must be 1..4");
  const img = decodePng(png);
  img.totalSlots = img.width * img.height * 3;
  if (img.totalSlots > MAX_SLOTS) throw new Error("cover image too large");
  const { channels, stride } = rgbSlots(img);
  img.channels = channels;
  const capacityBytes = Math.floor((img.totalSlots * bits) / 8);
  const mask = (1 << bits) - 1;
  const maxBits = capacityBytes * 8;
  const readBits = (startBit, countBits) => {
    const out = Buffer.alloc(Math.ceil(countBits / 8));
    for (let i = 0; i < countBits; i++) {
      const bitIndex = startBit + i;
      if (bitIndex >= maxBits) throw new Error("carrier capacity exceeded while reading frame");
      const slot = Math.floor(bitIndex / bits);
      const k = bitIndex % bits;
      const ci = channelIndexForSlot(img, slot, stride);
      const bit = ((img.data[ci] & mask) >> k) & 1;
      if (bit) out[i >> 3] |= 1 << (i & 7);
    }
    return out;
  };

  // Bits are not byte aligned per slot unless bits divides 8; reading arbitrary
  // bit ranges handles bits=1..4 uniformly.
  const header = readBits(0, FRAME_HEADER_LEN * 8);
  if (!header.subarray(0, 4).equals(FRAME_MAGIC)) throw new Error("no my123pan carrier frame found");
  const version = header.readUInt8(4);
  if (version !== FRAME_VERSION) throw new Error(`unsupported carrier frame version: ${version}`);
  const storedBits = header.readUInt8(5);
  if (storedBits !== bits) throw new Error(`carrier uses bits=${storedBits}, but extraction requested bits=${bits}`);
  const length = header.readUInt32BE(8);
  const frameBytes = FRAME_HEADER_LEN + length + FRAME_CHECK_LEN;
  if (frameBytes > capacityBytes) throw new Error("carrier frame length exceeds image capacity");
  const payloadBits = length * 8;
  const payload = readBits(FRAME_HEADER_LEN * 8, payloadBits);
  const checksum = readBits((FRAME_HEADER_LEN + length) * 8, FRAME_CHECK_LEN * 8);
  const expected = crypto.createHash("sha256").update(payload).digest().subarray(0, FRAME_CHECK_LEN);
  if (!checksum.equals(expected)) throw new Error("carrier frame checksum mismatch (wrong bits or corrupted image)");
  return { payload, frameBytes, header: { version, bits: storedBits, length }, width: img.width, height: img.height };
}

export function imageStats(img) {
  return { width: img.width, height: img.height, channels: img.channels };
}
