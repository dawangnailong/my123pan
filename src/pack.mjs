// Assemble encryption + PNG LSB carrier into a single "packed" PNG.
import { encryptBuffer, decryptBuffer } from "./crypto.mjs";
import { embedInPng, extractFromPng, carrierCapacityBytes } from "./carrier.mjs";
import { encodePng, generateCover } from "./png.mjs";

/**
 * Encrypt data and embed the ciphertext into a PNG cover (supplied or generated).
 * @param {{data:Buffer, passphrase:string, coverPng?:Buffer, width?:number, height?:number, bits?:number, compress?:boolean, seed?:number, scryptN?:number}} args
 */
export function pack({ data, passphrase, coverPng, width = 1920, height = 1080, bits = 1, compress = true, seed, scryptN }) {
  const encrypted = encryptBuffer(data, passphrase, { compress, scryptN });
  const cover = coverPng ?? encodePng(generateCover({ width, height, seed: seed ?? 0x5eed1234 }));
  const embedded = embedInPng({ coverPng: cover, payload: encrypted, bits });
  return {
    png: embedded.png,
    stats: {
      inputBytes: data.length,
      ciphertextBytes: encrypted.length,
      outputBytes: embedded.png.length,
      width: embedded.width,
      height: embedded.height,
      bits: embedded.bits,
      capacityBytes: embedded.capacityBytes,
      frameBytes: embedded.frameBytes,
      usedRatio: embedded.usedRatio,
      expansion: embedded.png.length / Math.max(1, data.length),
      encryptedExpansion: embedded.png.length / Math.max(1, encrypted.length),
    },
  };
}

/**
 * Extract and decrypt a packed PNG.
 * @param {{png:Buffer, passphrase:string, bits?:number, scryptN?:number}} args
 */
export function unpack({ png, passphrase, bits = 1, scryptN }) {
  const extracted = extractFromPng({ png, bits });
  const data = decryptBuffer(extracted.payload, passphrase, { scryptN });
  return {
    data,
    stats: {
      pngBytes: png.length,
      ciphertextBytes: extracted.payload.length,
      frameBytes: extracted.frameBytes,
      width: extracted.width,
      height: extracted.height,
      outputBytes: data.length,
    },
  };
}

export { carrierCapacityBytes };
