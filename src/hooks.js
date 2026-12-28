import {
  ImageCache,
  computeRecipeHash,
  computeSourceHash,
  makeCacheKey,
  resolveCacheDir,
} from "./cache.js";
import {
  compressImage,
  getEncoderVersions,
  isSupportedInputMime,
  normalizeMime,
} from "./compress.js";
import {
  matchesAgent,
  matchesModel,
  matchesProtocol,
  normalizeOptions,
} from "./config.js";
import {
  decodeBase64Strict,
  estimateBase64Bytes,
  normalizeBase64,
  scanProtocolImages,
} from "./protocols.js";

const VALID_REPORT_CODES = new Set([
  "ready",
  "empty",
  "unbound",
  "unauthorized",
  "unavailable",
  "invalid",
  "skipped",
]);

const cacheRegistry = new Map();

export function getOrCreateCache(options) {
  const dir = resolveCacheDir(options.cacheDir);
  let cache = cacheRegistry.get(dir);
  if (!cache) {
    cache = new ImageCache({
      cacheDir: dir,
      diskCacheMaxBytes: options.diskCacheMaxBytes,
      diskCacheEviction: options.diskCacheEviction,
      diskCacheMaxEntryBytes: options.diskCacheMaxEntryBytes,
      memoryCacheMaxBytes: options.memoryCacheMaxBytes,
      debug: options.debug,
    });
    cacheRegistry.set(dir, cache);
  } else {
    cache.updateConfig({
      diskCacheMaxBytes: options.diskCacheMaxBytes,
      diskCacheEviction: options.diskCacheEviction,
      diskCacheMaxEntryBytes: options.diskCacheMaxEntryBytes,
      memoryCacheMaxBytes: options.memoryCacheMaxBytes,
      debug: options.debug,
    });
  }
  return cache;
}

export function clearAllMemoryCaches() {
  for (const cache of cacheRegistry.values()) {
    cache.clearMemory();
  }
}

export async function flushAllCaches() {
  await Promise.all(Array.from(cacheRegistry.values(), (c) => c.flush()));
}

export function resetCacheRegistry() {
  for (const cache of cacheRegistry.values()) {
    cache._clearFlushTimer();
  }
  cacheRegistry.clear();
}

function safeReport(ctx, code, count = 0) {
  if (typeof ctx?.report !== "function") return;
  if (!VALID_REPORT_CODES.has(code)) return;
  const safeCount =
    typeof count === "number" && Number.isFinite(count)
      ? Math.min(32768, Math.max(0, Math.trunc(count)))
      : 0;
  try {
    ctx.report(code, safeCount);
  } catch {
    // ignore reporter failures
  }
}

function raceWithDeadline(promise, remainingMs, signal) {
  if (signal?.aborted || remainingMs <= 0) {
    return Promise.resolve({ timedOut: true });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const onAbort = () => finish({ timedOut: true });
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    timer = setTimeout(() => finish({ timedOut: true }), remainingMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }

    promise.then(
      (result) => finish({ timedOut: false, result }),
      (error) => finish({ timedOut: false, error })
    );
  });
}

export function createOnRequest(deps = {}) {
  const compress = deps.compressImage || compressImage;
  const getVersions = deps.getEncoderVersions || getEncoderVersions;
  const getCache = deps.getCache || getOrCreateCache;

  return async function onRequest(body, ctx) {
    const startTime = Date.now();
    try {
      if (!body || typeof body !== "object") {
        safeReport(ctx, "invalid", 0);
        return undefined;
      }

      const options = normalizeOptions(ctx?.options);
      const logDebug = (...args) => {
        if (options.debug) {
          console.error("[magpie-image-cache]", ...args);
        }
      };

      if (!options.enabled) {
        safeReport(ctx, "skipped", 0);
        return undefined;
      }

      if (ctx?.signal?.aborted) {
        safeReport(ctx, "skipped", 0);
        return undefined;
      }

      if (!matchesProtocol(ctx?.protocol, options.protocols)) {
        safeReport(ctx, "skipped", 0);
        return undefined;
      }

      if (!matchesAgent(ctx?.agent, options.agents)) {
        safeReport(ctx, "skipped", 0);
        return undefined;
      }

      if (!matchesModel(body.model, options.models)) {
        safeReport(ctx, "skipped", 0);
        return undefined;
      }

      const slots = scanProtocolImages(ctx.protocol, body, options);
      if (slots.length === 0) {
        safeReport(ctx, "empty", 0);
        return undefined;
      }

      const versions = getVersions();
      const recipeHash = computeRecipeHash(options, versions);
      const groups = new Map();

      for (const slot of slots) {
        const mime = normalizeMime(slot.mime);
        if (!isSupportedInputMime(mime, options)) continue;

        // Fast upper-bound byte check before stripping whitespace or hashing
        if (Math.floor((slot.rawData.length * 3) / 4) < options.minBytes) {
          continue;
        }

        const cleanData = normalizeBase64(slot.rawData);
        const estimatedBytes = estimateBase64Bytes(cleanData);
        if (estimatedBytes < options.minBytes) {
          continue;
        }

        const sourceHash = computeSourceHash(cleanData);
        const cacheKey = makeCacheKey(sourceHash, recipeHash);

        let group = groups.get(cacheKey);
        if (!group) {
          group = {
            cacheKey,
            sourceHash,
            mime,
            cleanData,
            slots: [],
          };
          groups.set(cacheKey, group);
        }
        group.slots.push(slot);
      }

      if (groups.size === 0) {
        safeReport(ctx, "empty", 0);
        return undefined;
      }

      const cache = getCache(options);
      const uncachedGroups = [];
      let replacedCount = 0;

      // Phase 1: Fast backfill from L1/L2 cache first so cached history images
      // are always applied before spending time budget on uncached images.
      for (const group of groups.values()) {
        let cached = null;
        try {
          cached = await cache.get(group.cacheKey, group.sourceHash);
        } catch (err) {
          logDebug("cache.get failed:", err?.message || err);
        }

        if (cached) {
          if (cached.kind === "hit") {
            for (const slot of group.slots) {
              slot.apply(cached.mime, cached.data);
            }
            replacedCount += group.slots.length;
            continue;
          }
          if (cached.kind === "none" && options.negativeCacheEnabled) {
            continue;
          }
        }

        uncachedGroups.push(group);
      }

      // Phase 2: Compress uncached images with concurrency limit and progressive soft timeout.
      if (uncachedGroups.length > 0) {
        const deadline = startTime + options.selfTimeoutMs;
        let nextIdx = 0;
        let stopRequested = false;

        const processOne = async (group) => {
          const inputBuf = decodeBase64Strict(group.cleanData);
          if (!inputBuf || inputBuf.length < options.minBytes) {
            return { kind: "skip", reason: "invalid_or_small_base64" };
          }

          return cache.runInFlight(group.cacheKey, async () => {
            const res = await compress(inputBuf, group.mime, group.cleanData, options);
            if (res && res.kind === "hit") {
              await cache.set(group.cacheKey, {
                kind: "hit",
                mime: res.mime,
                data: res.data,
                bytes: res.bytes,
                sourceHash: group.sourceHash,
              });
            } else if (res && res.kind === "none" && options.negativeCacheEnabled) {
              await cache.set(group.cacheKey, {
                kind: "none",
                sourceHash: group.sourceHash,
              });
            }
            return res;
          });
        };

        const workerCount = Math.min(options.concurrency, uncachedGroups.length);
        const workers = [];

        for (let w = 0; w < workerCount; w++) {
          workers.push(
            (async () => {
              while (!stopRequested) {
                const remaining = deadline - Date.now();
                if (remaining <= 0 || ctx?.signal?.aborted) {
                  stopRequested = true;
                  break;
                }

                const idx = nextIdx++;
                if (idx >= uncachedGroups.length) break;
                const group = uncachedGroups[idx];

                const taskPromise = processOne(group);
                // Prevent unhandled rejections if we stop awaiting due to timeout
                taskPromise.catch((err) => {
                  logDebug("background compression error:", err?.message || err);
                });

                const outcome = await raceWithDeadline(
                  taskPromise,
                  deadline - Date.now(),
                  ctx?.signal
                );

                if (outcome.timedOut) {
                  logDebug("soft timeout reached; returning partial replacements");
                  stopRequested = true;
                  break;
                }

                if (outcome.error) {
                  logDebug("image compression failed, skipping:", outcome.error?.message || outcome.error);
                  continue;
                }

                const res = outcome.result;
                if (res && res.kind === "hit") {
                  for (const slot of group.slots) {
                    slot.apply(res.mime, res.data);
                  }
                  replacedCount += group.slots.length;
                }
              }
            })()
          );
        }

        await Promise.all(workers);
      }

      if (replacedCount === 0) {
        safeReport(ctx, "empty", 0);
        return undefined;
      }

      safeReport(ctx, "ready", replacedCount);
      return body;
    } catch (err) {
      if (ctx?.options?.debug) {
        console.error("[magpie-image-cache] unexpected error:", err?.message || err);
      }
      safeReport(ctx, "unavailable", 0);
      return undefined;
    }
  };
}

export const onRequest = createOnRequest();
