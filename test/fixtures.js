import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";

// Deterministic PRNG (xorshift32) so generated large images are repeatable and realistic.
function makePatternRaw(width, height, channels, seed = 1, alphaPattern = false) {
  const buf = Buffer.alloc(width * height * channels);
  let state = seed >>> 0 || 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      const idx = (y * width + x) * channels;
      // Smooth gradient mixed with fine texture -> large PNG, compresses very well to JPEG/WebP
      const gx = (x * 255) / width;
      const gy = (y * 255) / height;
      const jitter = state & 0x1f;
      buf[idx] = Math.min(255, Math.floor((gx + jitter) % 256));
      buf[idx + 1] = Math.min(255, Math.floor((gy + ((state >>> 8) & 0x1f)) % 256));
      buf[idx + 2] = Math.min(255, Math.floor(((gx + gy) / 2 + ((state >>> 16) & 0x1f)) % 256));
      if (channels === 4) {
        // Left half fully transparent, right half opaque when alphaPattern is true
        buf[idx + 3] = alphaPattern ? (x < width / 2 ? 0 : 255) : 255;
      }
    }
  }
  return buf;
}

export async function makeLargePng(seed = 1, width = 1800, height = 1000) {
  const raw = makePatternRaw(width, height, 3, seed, false);
  const buf = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 1 })
    .toBuffer();
  return { buf, b64: buf.toString("base64"), mime: "image/png" };
}

export async function makeLargeAlphaPng(seed = 2, width = 1800, height = 1000) {
  const raw = makePatternRaw(width, height, 4, seed, true);
  const buf = await sharp(raw, { raw: { width, height, channels: 4 } })
    .png({ compressionLevel: 1 })
    .toBuffer();
  return { buf, b64: buf.toString("base64"), mime: "image/png" };
}

export async function makeLargeJpeg(seed = 3, width = 2000, height = 1400) {
  const raw = makePatternRaw(width, height, 3, seed, false);
  const buf = await sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 100, chromaSubsampling: "4:4:4" })
    .toBuffer();
  return { buf, b64: buf.toString("base64"), mime: "image/jpeg" };
}

export async function makeLargeWebp(seed = 4, width = 1800, height = 1000) {
  const raw = makePatternRaw(width, height, 3, seed, false);
  const buf = await sharp(raw, { raw: { width, height, channels: 3 } })
    .webp({ lossless: true, effort: 0 })
    .toBuffer();
  return { buf, b64: buf.toString("base64"), mime: "image/webp" };
}

export async function makeSmallPng(seed = 5, width = 64, height = 64) {
  const raw = makePatternRaw(width, height, 3, seed, false);
  const buf = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
  return { buf, b64: buf.toString("base64"), mime: "image/png" };
}

export function injectApngChunk(pngBuf) {
  // Insert a minimal acTL chunk right after IHDR (offset 8 + 4 + 4 + 13 + 4 = 33)
  const ihdrEnd = 8 + 12 + pngBuf.readUInt32BE(8);
  const acTL = Buffer.alloc(20);
  acTL.writeUInt32BE(8, 0); // length = 8
  acTL.write("acTL", 4, "ascii");
  acTL.writeUInt32BE(2, 8); // num_frames = 2
  acTL.writeUInt32BE(0, 12); // num_plays = 0
  acTL.writeUInt32BE(0, 16); // dummy CRC (only acTL chunk presence is checked)
  return Buffer.concat([pngBuf.subarray(0, ihdrEnd), acTL, pngBuf.subarray(ihdrEnd)]);
}

export async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "magpie-img-cache-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
