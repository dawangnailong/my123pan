// Minimal, dependency-free PNG reader/writer (8-bit RGB / RGBA, non-interlaced)
// plus a deterministic abstract cover generator used only when no real cover
// image is supplied. For anything that will hit a real service, prefer a real
// photograph passed with --cover.
import zlib from "node:zlib";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * @param {Buffer} buf
 * @returns {{width:number,height:number,channels:3|6,colorType:2|6,bitDepth:number,data:Buffer}}
 */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (!buf.subarray(0, 8).equals(PNG_SIG)) throw new Error("not a PNG file");
  let off = 8;
  let ihdr = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const length = buf.readUInt32BE(off); off += 4;
    const type = buf.subarray(off, off + 4).toString("ascii"); off += 4;
    if (off + length + 4 > buf.length) throw new Error("truncated PNG chunk");
    const data = buf.subarray(off, off + length); off += length;
    const crcStored = buf.readUInt32BE(off); off += 4;
    const crcCalc = crc32(Buffer.concat([Buffer.from(type, "ascii"), data]));
    if (crcStored !== crcCalc) throw new Error(`PNG CRC mismatch in ${type}`);
    if (type === "IHDR") {
      if (length !== 13) throw new Error("bad IHDR length");
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (!ihdr) throw new Error("PNG has no IHDR");
  if (ihdr.bitDepth !== 8) throw new Error(`unsupported PNG bit depth: ${ihdr.bitDepth}`);
  if (ihdr.colorType !== 2 && ihdr.colorType !== 6) {
    throw new Error(`unsupported PNG color type ${ihdr.colorType} (need RGB=2 or RGBA=6, 8-bit)`);
  }
  if (ihdr.compression !== 0 || ihdr.filter !== 0) throw new Error("unsupported PNG compression/filter method");
  if (ihdr.interlace !== 0) throw new Error("interlaced PNG is not supported");
  const channels = ihdr.colorType === 2 ? 3 : 4;
  const stride = ihdr.width * channels;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const expected = ihdr.height * (stride + 1);
  if (raw.length !== expected) {
    throw new Error(`unexpected PNG scanline size: got ${raw.length}, expected ${expected}`);
  }
  const out = Buffer.alloc(ihdr.height * stride);
  let prevRow = Buffer.alloc(stride);
  for (let y = 0; y < ihdr.height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowIn = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const row = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? row[x - channels] : 0;
      const up = prevRow[x];
      const upLeft = x >= channels ? prevRow[x - channels] : 0;
      let v = rowIn[x];
      switch (filter) {
        case 0: v = v; break;
        case 1: v = (v + left) & 0xff; break;
        case 2: v = (v + up) & 0xff; break;
        case 3: v = (v + ((left + up) >> 1)) & 0xff; break;
        case 4: v = (v + paeth(left, up, upLeft)) & 0xff; break;
        default: throw new Error(`unsupported PNG filter type ${filter}`);
      }
      row[x] = v;
    }
    prevRow = row;
  }
  return { ...ihdr, channels, data: out };
}

/**
 * Encode 8-bit RGB/RGBA pixels into PNG (filter type 0 for every row).
 * @param {{width:number,height:number,channels?:3|4,data:Buffer}} img
 * @returns {Buffer}
 */
export function encodePng({ width, height, channels = 3, data }) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error("invalid PNG dimensions");
  }
  if (channels !== 3 && channels !== 4) throw new Error("channels must be 3 or 4");
  const stride = width * channels;
  if (!Buffer.isBuffer(data) || data.length !== stride * height) {
    throw new Error(`pixel buffer length ${data?.length} does not match ${width}x${height}x${channels}`);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = channels === 3 ? 2 : 6; // color type
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const filtered = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const rowOut = y * (stride + 1);
    const rowIn = y * stride;
    filtered[rowOut] = 1; // filter: Sub — good for smooth/gradient images
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? data[rowIn + x - channels] : 0;
      filtered[rowOut + 1 + x] = (data[rowIn + x] - left) & 0xff;
    }
  }
  const compressed = zlib.deflateSync(filtered, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", compressed),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate a smooth, wallpaper-like RGB image. This is a *fallback* carrier so
 * tests and small backups work without a supplied cover; it is not a claim of
 * photographic realism. Pass a real PNG cover in production use.
 * @param {{width?:number,height?:number,seed?:number}} [opts]
 */
export function generateCover({ width = 1920, height = 1080, seed = 123456789 } = {}) {
  const rng = mulberry32(seed >>> 0);
  // Low-frequency value-noise lattice (16x16) for broad, photo-like variation.
  const G = 16;
  const grid = new Float32Array((G + 1) * (G + 1) * 3);
  for (let i = 0; i < grid.length; i++) grid[i] = rng();
  const sample = (x, y, ch) => {
    const fx = (x / width) * G;
    const fy = (y / height) * G;
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const tx = fx - x0, ty = fy - y0;
    const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
    const idx = (xx, yy) => ((yy % (G + 1)) * (G + 1) + (xx % (G + 1))) * 3 + ch;
    const a = grid[idx(x0, y0)], b = grid[idx(x0 + 1, y0)];
    const c = grid[idx(x0, y0 + 1)], d = grid[idx(x0 + 1, y0 + 1)];
    const top = a + (b - a) * sx;
    const bot = c + (d - c) * sx;
    return top + (bot - top) * sy;
  };
  const data = Buffer.alloc(width * height * 3);
  const rng2 = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  for (let y = 0; y < height; y++) {
    const gy = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x++) {
      const gx = x / Math.max(1, width - 1);
      const n0 = sample(x, y, 0), n1 = sample(x, y, 1), n2 = sample(x, y, 2);
      const glow = Math.exp(-(((gx - 0.68) ** 2) / 0.09 + ((gy - 0.28) ** 2) / 0.05));
      const wave = 0.5 + 0.5 * Math.sin((gx * 7 + gy * 3 + n0 * 2.5) * Math.PI);
      const r = 28 + 132 * (1 - gy) * n0 + 110 * glow + 18 * n1 - 22 * wave;
      const g = 46 + 96 * (1 - gy) * n1 + 72 * glow + 20 * wave + 12 * gy;
      const b = 92 + 96 * gy * n2 + 54 * glow + 32 * (1 - gy) * n0 + 16 * n2;
      const i = (y * width + x) * 3;
      data[i] = Math.max(0, Math.min(255, Math.round(r)));
      data[i + 1] = Math.max(0, Math.min(255, Math.round(g)));
      data[i + 2] = Math.max(0, Math.min(255, Math.round(b)));
    }
  }
  return { width, height, channels: 3, data };
}
