import { afterEach, describe, expect, test } from "bun:test";
import sharp from "sharp";
import { compressImage } from "../src/compress.js";
import { createOnRequest, onRequest, resetCacheRegistry } from "../src/hooks.js";
import { formatDataUrl, parseDataUrl } from "../src/protocols.js";
import {
  injectApngChunk,
  makeLargeAlphaPng,
  makeLargeJpeg,
  makeLargePng,
  makeLargeWebp,
  makeSmallPng,
  withTempDir,
} from "./fixtures.js";

afterEach(() => {
  resetCacheRegistry();
});

describe("real sharp compression behavior", () => {
  test("compresses >512 KiB PNG to JPEG and enforces maxEdge", async () => {
    const png = await makeLargePng(101, 2000, 1200);
    expect(png.buf.length).toBeGreaterThan(524288);

    await withTempDir(async (cacheDir) => {
      const body = {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: formatDataUrl(png.mime, png.b64) }],
          },
        ],
      };

      const res = await onRequest(body, {
        protocol: "responses",
        options: { cacheDir, maxEdge: 1568, quality: 82, outputFormat: "jpeg" },
      });

      expect(res).toBe(body);
      const parsed = parseDataUrl(body.input[0].content[0].image_url);
      expect(parsed.mime).toBe("image/jpeg");
      const outBuf = Buffer.from(parsed.data, "base64");
      expect(outBuf.length).toBeLessThan(png.buf.length * 0.5);

      const meta = await sharp(outBuf).metadata();
      expect(meta.format).toBe("jpeg");
      expect(Math.max(meta.width, meta.height)).toBeLessThanOrEqual(1568);
    });
  });

  test("flattens alpha PNG onto white background when converting to JPEG", async () => {
    const alphaPng = await makeLargeAlphaPng(102, 1600, 900);
    expect(alphaPng.buf.length).toBeGreaterThan(524288);

    await withTempDir(async (cacheDir) => {
      const body = {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: formatDataUrl(alphaPng.mime, alphaPng.b64) }],
          },
        ],
      };

      const res = await onRequest(body, {
        protocol: "responses",
        options: {
          cacheDir,
          outputFormat: "jpeg",
          alphaFlatten: true,
          alphaBg: "#ffffff",
        },
      });

      expect(res).toBe(body);
      const parsed = parseDataUrl(body.input[0].content[0].image_url);
      expect(parsed.mime).toBe("image/jpeg");

      const outBuf = Buffer.from(parsed.data, "base64");
      const { data, info } = await sharp(outBuf).raw().toBuffer({ resolveWithObject: true });
      // Sample pixel well inside the left transparent half (x=50, y=50) -> should be white (~255,255,255)
      const idx = (50 * info.width + 50) * info.channels;
      expect(data[idx]).toBeGreaterThanOrEqual(250);
      expect(data[idx + 1]).toBeGreaterThanOrEqual(250);
      expect(data[idx + 2]).toBeGreaterThanOrEqual(250);
    });
  });

  test("outputFormat=auto with alphaFlatten=false encodes alpha PNG as WebP", async () => {
    const alphaPng = await makeLargeAlphaPng(103, 1600, 900);

    await withTempDir(async (cacheDir) => {
      const body = {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: formatDataUrl(alphaPng.mime, alphaPng.b64) }],
          },
        ],
      };

      const res = await onRequest(body, {
        protocol: "responses",
        options: {
          cacheDir,
          outputFormat: "auto",
          alphaFlatten: false,
        },
      });

      expect(res).toBe(body);
      const parsed = parseDataUrl(body.input[0].content[0].image_url);
      expect(parsed.mime).toBe("image/webp");
    });
  });

  test("compresses >512 KiB JPEG and >512 KiB WebP (respecting compressWebp)", async () => {
    const jpeg = await makeLargeJpeg(104, 2000, 1400);
    const webp = await makeLargeWebp(105, 1800, 1000);
    expect(jpeg.buf.length).toBeGreaterThan(524288);
    expect(webp.buf.length).toBeGreaterThan(524288);

    await withTempDir(async (cacheDir) => {
      const bodyJpeg = {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: formatDataUrl(jpeg.mime, jpeg.b64) }],
          },
        ],
      };
      const resJpeg = await onRequest(bodyJpeg, {
        protocol: "responses",
        options: { cacheDir },
      });
      expect(resJpeg).toBe(bodyJpeg);
      const outJpeg = parseDataUrl(bodyJpeg.input[0].content[0].image_url);
      expect(outJpeg.mime).toBe("image/jpeg");
      expect(Buffer.from(outJpeg.data, "base64").length).toBeLessThan(jpeg.buf.length * 0.9);

      // WebP skipped when compressWebp: false
      const bodyWebpSkip = {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: formatDataUrl(webp.mime, webp.b64) }],
          },
        ],
      };
      expect(
        await onRequest(bodyWebpSkip, {
          protocol: "responses",
          options: { cacheDir, compressWebp: false },
        })
      ).toBeUndefined();

      // WebP compressed when compressWebp: true
      const bodyWebpOk = {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: formatDataUrl(webp.mime, webp.b64) }],
          },
        ],
      };
      const resWebp = await onRequest(bodyWebpOk, {
        protocol: "responses",
        options: { cacheDir, compressWebp: true },
      });
      expect(resWebp).toBe(bodyWebpOk);
      const outWebp = parseDataUrl(bodyWebpOk.input[0].content[0].image_url);
      expect(outWebp.mime).toBe("image/jpeg");
      expect(Buffer.from(outWebp.data, "base64").length).toBeLessThan(webp.buf.length * 0.9);
    });
  });

  test("skips <512 KiB images without invoking encoder", async () => {
    const small = await makeSmallPng(106);
    expect(small.buf.length).toBeLessThan(524288);
    let encodeCalls = 0;

    const hook = createOnRequest({
      compressImage: async (...args) => {
        encodeCalls++;
        return compressImage(...args);
      },
    });

    await withTempDir(async (cacheDir) => {
      const body = {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: formatDataUrl(small.mime, small.b64) }],
          },
        ],
      };
      const res = await hook(body, {
        protocol: "responses",
        options: { cacheDir },
      });
      expect(res).toBeUndefined();
      expect(encodeCalls).toBe(0);
    });
  });

  test("writes negative cache for incompressible image and skips encoder on subsequent requests", async () => {
    // Already-compressed JPEG with minSavingsPercent: 95 will not meet savings target
    const jpeg = await makeLargeJpeg(107, 1600, 1200);
    let encodeCalls = 0;

    const hook = createOnRequest({
      compressImage: async (...args) => {
        encodeCalls++;
        return compressImage(...args);
      },
    });

    await withTempDir(async (cacheDir) => {
      const makeBody = () => ({
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: formatDataUrl(jpeg.mime, jpeg.b64) }],
          },
        ],
      });

      const opts = {
        cacheDir,
        minSavingsPercent: 98,
        negativeCacheEnabled: true,
      };

      const res1 = await hook(makeBody(), { protocol: "responses", options: opts });
      expect(res1).toBeUndefined();
      expect(encodeCalls).toBe(1);

      // Second request hits negative cache -> 0 encoder calls
      const res2 = await hook(makeBody(), { protocol: "responses", options: opts });
      expect(res2).toBeUndefined();
      expect(encodeCalls).toBe(1);
    });
  });

  test("fail-safe: skips APNG, corrupt base64, and mismatched magic bytes without breaking valid images", async () => {
    const validPng = await makeLargePng(108);
    const apngBuf = injectApngChunk(validPng.buf);
    const fakeLargeInvalidB64 = "!!!not-base64!!!".repeat(60000);
    const fakeLargeWrongMagic = Buffer.alloc(600000, 0x41).toString("base64");

    await withTempDir(async (cacheDir) => {
      const body = {
        input: [
          {
            role: "user",
            content: [
              { type: "input_image", image_url: formatDataUrl("image/png", apngBuf.toString("base64")) },
              { type: "input_image", image_url: formatDataUrl("image/png", fakeLargeInvalidB64) },
              { type: "input_image", image_url: formatDataUrl("image/jpeg", fakeLargeWrongMagic) },
              { type: "input_image", image_url: formatDataUrl(validPng.mime, validPng.b64) },
            ],
          },
        ],
      };

      const res = await onRequest(body, {
        protocol: "responses",
        options: { cacheDir, compressAnimated: false },
      });

      expect(res).toBe(body);
      // First 3 skipped untouched
      expect(body.input[0].content[0].image_url.startsWith("data:image/png;base64,")).toBe(true);
      expect(body.input[0].content[1].image_url).toBe(formatDataUrl("image/png", fakeLargeInvalidB64));
      expect(body.input[0].content[2].image_url).toBe(formatDataUrl("image/jpeg", fakeLargeWrongMagic));
      // 4th valid image compressed
      expect(body.input[0].content[3].image_url.startsWith("data:image/jpeg;base64,")).toBe(true);
    });
  });

  test("compresses static GIF and skips multi-frame animated GIF when compressAnimated=false", async () => {
    // Build a smooth photographic gradient (large when dithered to GIF, tiny as JPEG)
    const width = 1000;
    const height = 800;
    const frameSize = width * height * 3;
    const twoFrames = Buffer.alloc(frameSize * 2);
    for (let f = 0; f < 2; f++) {
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = f * frameSize + (y * width + x) * 3;
          twoFrames[idx] = Math.floor(((x + f * 50) * 255) / width) & 0xff;
          twoFrames[idx + 1] = Math.floor((y * 255) / height) & 0xff;
          twoFrames[idx + 2] = Math.floor(((x + y) * 127) / (width + height)) & 0xff;
        }
      }
    }
    const animGifBuf = await sharp(twoFrames, {
      raw: { width, height: height * 2, channels: 3, pageHeight: height },
    })
      .gif({ delay: [100, 100] })
      .toBuffer();

    const staticGifBuf = await sharp(twoFrames.subarray(0, frameSize), {
      raw: { width, height, channels: 3 },
    })
      .gif()
      .toBuffer();

    const animMeta = await sharp(animGifBuf).metadata();
    expect(animMeta.pages).toBe(2);

    await withTempDir(async (cacheDir) => {
      // Animated GIF skipped when compressAnimated: false
      const bodyAnim = {
        input: [
          {
            role: "user",
            content: [
              {
                type: "input_image",
                image_url: formatDataUrl("image/gif", animGifBuf.toString("base64")),
              },
            ],
          },
        ],
      };
      const resAnim = await onRequest(bodyAnim, {
        protocol: "responses",
        options: { cacheDir, minBytes: 1024, compressAnimated: false },
      });
      expect(resAnim).toBeUndefined();

      // Static GIF compressed to JPEG
      const bodyStatic = {
        input: [
          {
            role: "user",
            content: [
              {
                type: "input_image",
                image_url: formatDataUrl("image/gif", staticGifBuf.toString("base64")),
              },
            ],
          },
        ],
      };
      const resStatic = await onRequest(bodyStatic, {
        protocol: "responses",
        options: { cacheDir, minBytes: 1024, compressAnimated: false },
      });
      expect(resStatic).toBe(bodyStatic);
      expect(parseDataUrl(bodyStatic.input[0].content[0].image_url).mime).toBe("image/jpeg");
    });
  });
});
