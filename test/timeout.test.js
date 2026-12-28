import { afterEach, describe, expect, test } from "bun:test";
import { createOnRequest, resetCacheRegistry } from "../src/hooks.js";
import { formatDataUrl, parseDataUrl } from "../src/protocols.js";
import { makeLargePng, withTempDir } from "./fixtures.js";

afterEach(() => {
  resetCacheRegistry();
});

describe("progressive soft timeout and AbortSignal handling", () => {
  test("cached images are replaced first; fast uncached completes; slow uncached times out cleanly without losing replacements", async () => {
    const imgCached = await makeLargePng(301);
    const imgFast = await makeLargePng(302);
    const imgSlow = await makeLargePng(303);

    const fastOutB64 = Buffer.from("fast-compressed-jpeg").toString("base64");
    const cachedOutB64 = Buffer.from("cached-compressed-jpeg").toString("base64");
    const slowOutB64 = Buffer.from("slow-compressed-jpeg").toString("base64");

    const hook = createOnRequest({
      compressImage: async (_buf, _mime, cleanB64) => {
        if (cleanB64 === imgCached.b64) {
          return { kind: "hit", mime: "image/jpeg", data: cachedOutB64, bytes: 22 };
        }
        if (cleanB64 === imgFast.b64) {
          await new Promise((r) => setTimeout(r, 15));
          return { kind: "hit", mime: "image/jpeg", data: fastOutB64, bytes: 20 };
        }
        // Slow image takes 600ms (way past selfTimeoutMs: 120)
        await new Promise((r) => setTimeout(r, 600));
        return { kind: "hit", mime: "image/jpeg", data: slowOutB64, bytes: 20 };
      },
    });

    await withTempDir(async (cacheDir) => {
      // Warm cache with imgCached first
      const warmBody = {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: formatDataUrl(imgCached.mime, imgCached.b64) }],
          },
        ],
      };
      await hook(warmBody, { protocol: "responses", options: { cacheDir } });

      // Put slow image FIRST in message order, cached image LAST, to verify cached images
      // are backfilled in Phase 1 before Phase 2 spends budget on slow images!
      const body = {
        input: [
          {
            role: "user",
            content: [
              { type: "input_image", image_url: formatDataUrl(imgFast.mime, imgFast.b64) },
              { type: "input_image", image_url: formatDataUrl(imgSlow.mime, imgSlow.b64) },
              { type: "input_image", image_url: formatDataUrl(imgCached.mime, imgCached.b64) },
            ],
          },
        ],
      };

      const start = Date.now();
      const res = await hook(body, {
        protocol: "responses",
        options: {
          cacheDir,
          selfTimeoutMs: 120,
          concurrency: 1,
        },
      });
      const elapsed = Date.now() - start;

      expect(res).toBe(body);
      expect(elapsed).toBeLessThan(450);

      // Fast image compressed before timeout
      expect(parseDataUrl(body.input[0].content[0].image_url)).toEqual({
        mime: "image/jpeg",
        data: fastOutB64,
      });
      // Slow image timed out -> untouched original PNG
      expect(body.input[0].content[1].image_url).toBe(formatDataUrl(imgSlow.mime, imgSlow.b64));
      // Cached image was prioritized and backfilled!
      expect(parseDataUrl(body.input[0].content[2].image_url)).toEqual({
        mime: "image/jpeg",
        data: cachedOutB64,
      });
    });
  });

  test("AbortSignal stops remaining uncached work while keeping cached hits", async () => {
    const imgCached = await makeLargePng(304);
    const imgSlow = await makeLargePng(305);

    const cachedOutB64 = Buffer.from("cached-ok").toString("base64");

    const hook = createOnRequest({
      compressImage: async (_buf, _mime, cleanB64) => {
        if (cleanB64 === imgCached.b64) {
          return { kind: "hit", mime: "image/jpeg", data: cachedOutB64, bytes: 9 };
        }
        await new Promise((r) => setTimeout(r, 500));
        return { kind: "hit", mime: "image/jpeg", data: cachedOutB64, bytes: 9 };
      },
    });

    await withTempDir(async (cacheDir) => {
      // Warm cache
      await hook(
        {
          input: [
            {
              role: "user",
              content: [{ type: "input_image", image_url: formatDataUrl(imgCached.mime, imgCached.b64) }],
            },
          ],
        },
        { protocol: "responses", options: { cacheDir } }
      );

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50);

      const body = {
        input: [
          {
            role: "user",
            content: [
              { type: "input_image", image_url: formatDataUrl(imgSlow.mime, imgSlow.b64) },
              { type: "input_image", image_url: formatDataUrl(imgCached.mime, imgCached.b64) },
            ],
          },
        ],
      };

      const start = Date.now();
      const res = await hook(body, {
        protocol: "responses",
        signal: controller.signal,
        options: { cacheDir, selfTimeoutMs: 5000 },
      });
      const elapsed = Date.now() - start;

      expect(res).toBe(body);
      expect(elapsed).toBeLessThan(300);
      // Slow image left untouched
      expect(body.input[0].content[0].image_url).toBe(formatDataUrl(imgSlow.mime, imgSlow.b64));
      // Cached image replaced
      expect(parseDataUrl(body.input[0].content[1].image_url).data).toBe(cachedOutB64);
    });
  });
});
