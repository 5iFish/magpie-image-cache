import { afterEach, describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ImageCache,
  computeSourceHash,
  makeCacheKey,
} from "../src/cache.js";
import { compressImage } from "../src/compress.js";
import {
  clearAllMemoryCaches,
  createOnRequest,
  flushAllCaches,
  resetCacheRegistry,
} from "../src/hooks.js";
import { formatDataUrl } from "../src/protocols.js";
import { makeLargePng, withTempDir } from "./fixtures.js";

afterEach(() => {
  resetCacheRegistry();
});

describe("two-tier cache reuse, Prompt Cache determinism & self-healing", () => {
  test("2nd request hits L1 with 0 encoder calls & byte-identical output; L2 disk recovers after memory clear", async () => {
    const img = await makeLargePng(201);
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
            content: [{ type: "input_image", image_url: formatDataUrl(img.mime, img.b64) }],
          },
        ],
      });

      // Turn 1: cold miss -> encodes once
      const body1 = makeBody();
      const res1 = await hook(body1, { protocol: "responses", options: { cacheDir } });
      expect(res1).toBe(body1);
      expect(encodeCalls).toBe(1);
      const out1 = body1.input[0].content[0].image_url;

      // Turn 2: L1 memory hit -> 0 encoder calls, byte-for-byte identical
      const body2 = makeBody();
      const res2 = await hook(body2, { protocol: "responses", options: { cacheDir } });
      expect(res2).toBe(body2);
      expect(encodeCalls).toBe(1);
      expect(body2.input[0].content[0].image_url).toBe(out1);

      // Clear L1 memory -> Turn 3 recovers from L2 disk with 0 encoder calls, byte-for-byte identical
      clearAllMemoryCaches();
      const body3 = makeBody();
      const res3 = await hook(body3, { protocol: "responses", options: { cacheDir } });
      expect(res3).toBe(body3);
      expect(encodeCalls).toBe(1);
      expect(body3.input[0].content[0].image_url).toBe(out1);

      // Simulate full process restart (reset registry) -> Turn 4 loads index.json from disk, 0 encoder calls
      await flushAllCaches();
      resetCacheRegistry();
      const body4 = makeBody();
      const res4 = await hook(body4, { protocol: "responses", options: { cacheDir } });
      expect(res4).toBe(body4);
      expect(encodeCalls).toBe(1);
      expect(body4.input[0].content[0].image_url).toBe(out1);
    });
  });

  test("corrupted disk entry file self-heals cleanly without throwing", async () => {
    await withTempDir(async (cacheDir) => {
      const cache = new ImageCache({
        cacheDir,
        diskCacheMaxBytes: 1024 * 1024,
        memoryCacheMaxBytes: 1024 * 1024,
      });

      const srcHash = computeSourceHash("AAAA".repeat(100));
      const key = makeCacheKey(srcHash, "0123456789abcdef");

      await cache.set(key, {
        kind: "hit",
        mime: "image/jpeg",
        data: "ZmFrZS1qcGVnLWRhdGE=",
        bytes: 14,
        sourceHash: srcHash,
      });

      // Clear memory and tamper with disk entry file
      cache.clearMemory();
      const entryFile = join(cacheDir, "entries", key.slice(0, 2), `${key}.json`);
      await writeFile(entryFile, '{"version":1,"corrupt":true', "utf8");

      // Should detect corruption, delete file, update index, and return null (miss)
      const hit = await cache.get(key, srcHash);
      expect(hit).toBeNull();
      expect(cache.getStats().diskEntries).toBe(0);
      expect(cache.getStats().diskBytes).toBe(0);

      // Re-writing works cleanly afterwards
      await cache.set(key, {
        kind: "hit",
        mime: "image/jpeg",
        data: "ZmFrZS1qcGVnLWRhdGE=",
        bytes: 14,
        sourceHash: srcHash,
      });
      cache.clearMemory();
      const recovered = await cache.get(key, srcHash);
      expect(recovered?.kind).toBe("hit");
      expect(recovered?.data).toBe("ZmFrZS1qcGVnLWRhdGE=");
      await cache.close();
    });
  });

  test("rebuilds index.json automatically if missing or corrupted", async () => {
    await withTempDir(async (cacheDir) => {
      const cache1 = new ImageCache({ cacheDir, diskCacheMaxBytes: 1024 * 1024 });
      const srcHash = computeSourceHash("BBBB".repeat(50));
      const key = makeCacheKey(srcHash, "fedcba9876543210");

      await cache1.set(key, {
        kind: "hit",
        mime: "image/jpeg",
        data: "cmVidWlsZC10ZXN0",
        bytes: 12,
        sourceHash: srcHash,
      });
      await cache1.close();

      // Delete index.json to force rebuild from entries/
      await rm(join(cacheDir, "index.json"));

      const cache2 = new ImageCache({ cacheDir, diskCacheMaxBytes: 1024 * 1024 });
      const entry = await cache2.get(key, srcHash);
      expect(entry).not.toBeNull();
      expect(entry.data).toBe("cmVidWlsZC10ZXN0");
      expect(cache2.getStats().diskEntries).toBe(1);
      await cache2.close();
    });
  });

  test("skips disk write when entry exceeds diskCacheMaxEntryBytes but keeps memory cache", async () => {
    await withTempDir(async (cacheDir) => {
      const cache = new ImageCache({
        cacheDir,
        diskCacheMaxBytes: 1024 * 1024,
        diskCacheMaxEntryBytes: 100,
        memoryCacheMaxBytes: 1024 * 1024,
      });

      const srcHash = computeSourceHash("CCCC".repeat(50));
      const key = makeCacheKey(srcHash, "1111222233334444");
      const data = "A".repeat(400);

      await cache.set(key, {
        kind: "hit",
        mime: "image/jpeg",
        data,
        bytes: 300, // > diskCacheMaxEntryBytes (100)
        sourceHash: srcHash,
      });

      // Present in memory
      expect((await cache.get(key, srcHash))?.data).toBe(data);
      // Not written to disk
      cache.clearMemory();
      expect(await cache.get(key, srcHash)).toBeNull();
      expect(cache.getStats().diskEntries).toBe(0);
      await cache.close();
    });
  });
});

describe("eviction policies: LRU vs FIFO and restart persistence", () => {
  function makeEntry(tag, payloadLen = 1000) {
    const srcHash = computeSourceHash(`src-${tag}`);
    const key = makeCacheKey(srcHash, "abcdef0123456789");
    const data = Buffer.alloc(payloadLen, tag.charCodeAt(0)).toString("base64");
    return {
      key,
      srcHash,
      entry: {
        kind: "hit",
        mime: "image/jpeg",
        data,
        bytes: payloadLen,
        sourceHash: srcHash,
      },
    };
  }

  test("disk LRU evicts least recently accessed entry and preserves order across restart", async () => {
    await withTempDir(async (cacheDir) => {
      // Each serialized JSON entry with 1000 raw bytes -> ~1336 base64 chars + ~260 overhead ≈ 1600 bytes.
      // Cap at 5200 bytes -> holds at most 3 entries cleanly.
      const maxBytes = 5200;
      const cache1 = new ImageCache({
        cacheDir,
        diskCacheMaxBytes: maxBytes,
        diskCacheEviction: "lru",
        memoryCacheMaxBytes: 0, // force disk reads
      });

      const a = makeEntry("A");
      const b = makeEntry("B");
      const c = makeEntry("C");
      const d = makeEntry("D");
      const e = makeEntry("E");

      await cache1.set(a.key, a.entry);
      await cache1.set(b.key, b.entry);
      await cache1.set(c.key, c.entry);
      expect(cache1.getStats().diskEntries).toBe(3);
      expect(cache1.getStats().diskBytes).toBeLessThanOrEqual(maxBytes);

      // Touch A so LRU order becomes B (oldest), C, A (newest)
      expect((await cache1.get(a.key, a.srcHash))?.kind).toBe("hit");

      // Write D -> should evict B (NOT A!)
      await cache1.set(d.key, d.entry);
      expect(cache1.getStats().diskBytes).toBeLessThanOrEqual(maxBytes);
      expect(await cache1.get(b.key, b.srcHash)).toBeNull();
      expect((await cache1.get(a.key, a.srcHash))?.kind).toBe("hit");
      expect((await cache1.get(c.key, c.srcHash))?.kind).toBe("hit");
      expect((await cache1.get(d.key, d.srcHash))?.kind).toBe("hit");

      // Now LRU order is A, C, D. Touch A again -> C becomes oldest!
      expect((await cache1.get(a.key, a.srcHash))?.kind).toBe("hit");
      await cache1.flush();
      await cache1.close();

      // Restart with a fresh ImageCache on the same directory
      const cache2 = new ImageCache({
        cacheDir,
        diskCacheMaxBytes: maxBytes,
        diskCacheEviction: "lru",
        memoryCacheMaxBytes: 0,
      });

      // Write E -> after restart reload, C (oldest lastAccessedAt) should be evicted, A and D stay!
      await cache2.set(e.key, e.entry);
      expect(cache2.getStats().diskBytes).toBeLessThanOrEqual(maxBytes);
      expect(await cache2.get(c.key, c.srcHash)).toBeNull();
      expect((await cache2.get(a.key, a.srcHash))?.kind).toBe("hit");
      expect((await cache2.get(d.key, d.srcHash))?.kind).toBe("hit");
      expect((await cache2.get(e.key, e.srcHash))?.kind).toBe("hit");
      await cache2.close();
    });
  });

  test("disk FIFO evicts oldest created entry even if accessed recently, and persists across restart", async () => {
    await withTempDir(async (cacheDir) => {
      const maxBytes = 5200;
      const cache1 = new ImageCache({
        cacheDir,
        diskCacheMaxBytes: maxBytes,
        diskCacheEviction: "fifo",
        memoryCacheMaxBytes: 0,
      });

      const a = makeEntry("A");
      const b = makeEntry("B");
      const c = makeEntry("C");
      const d = makeEntry("D");
      const e = makeEntry("E");

      await cache1.set(a.key, a.entry);
      await cache1.set(b.key, b.entry);
      await cache1.set(c.key, c.entry);

      // Access A repeatedly -> FIFO ignores access time
      await cache1.get(a.key, a.srcHash);
      await cache1.get(a.key, a.srcHash);

      // Write D -> A (earliest createdAt) must be evicted!
      await cache1.set(d.key, d.entry);
      expect(cache1.getStats().diskBytes).toBeLessThanOrEqual(maxBytes);
      expect(await cache1.get(a.key, a.srcHash)).toBeNull();
      expect((await cache1.get(b.key, b.srcHash))?.kind).toBe("hit");
      expect((await cache1.get(c.key, c.srcHash))?.kind).toBe("hit");
      expect((await cache1.get(d.key, d.srcHash))?.kind).toBe("hit");

      await cache1.close();

      // Restart -> write E -> B (next earliest createdAt) must be evicted!
      const cache2 = new ImageCache({
        cacheDir,
        diskCacheMaxBytes: maxBytes,
        diskCacheEviction: "fifo",
        memoryCacheMaxBytes: 0,
      });

      await cache2.set(e.key, e.entry);
      expect(cache2.getStats().diskBytes).toBeLessThanOrEqual(maxBytes);
      expect(await cache2.get(b.key, b.srcHash)).toBeNull();
      expect((await cache2.get(c.key, c.srcHash))?.kind).toBe("hit");
      expect((await cache2.get(d.key, d.srcHash))?.kind).toBe("hit");
      expect((await cache2.get(e.key, e.srcHash))?.kind).toBe("hit");
      await cache2.close();
    });
  });

  test("L1 memory LRU evicts least recently used when memoryCacheMaxBytes exceeded", async () => {
    await withTempDir(async (cacheDir) => {
      const cache = new ImageCache({
        cacheDir,
        diskCacheMaxBytes: 0, // memory only
        memoryCacheMaxBytes: 3000, // fits 2 entries (~1336 chars each), not 3
      });

      const a = makeEntry("A");
      const b = makeEntry("B");
      const c = makeEntry("C");

      await cache.set(a.key, a.entry);
      await cache.set(b.key, b.entry);
      // Touch A so B becomes LRU
      expect((await cache.get(a.key, a.srcHash))?.kind).toBe("hit");

      await cache.set(c.key, c.entry);
      expect(cache.getStats().memoryBytes).toBeLessThanOrEqual(3000);
      expect(await cache.get(b.key, b.srcHash)).toBeNull();
      expect((await cache.get(a.key, a.srcHash))?.kind).toBe("hit");
      expect((await cache.get(c.key, c.srcHash))?.kind).toBe("hit");
      await cache.close();
    });
  });
});
