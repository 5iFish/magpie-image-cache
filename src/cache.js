import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const INDEX_VERSION = 1;
const ENTRY_VERSION = 1;
const NEGATIVE_MEM_COST = 128;

export function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

export function computeSourceHash(normalizedBase64) {
  return sha256Hex(normalizedBase64);
}

export function computeRecipeHash(options, versions) {
  const payload = JSON.stringify({
    v: 1,
    sharp: versions?.sharp || "unknown",
    vips: versions?.vips || "unknown",
    outputFormat: options.outputFormat,
    maxEdge: options.maxEdge,
    quality: options.quality,
    alphaFlatten: options.alphaFlatten,
    alphaBg: options.alphaBg,
    minSavingsPercent: options.minSavingsPercent,
  });
  return sha256Hex(payload).slice(0, 16);
}

export function makeCacheKey(sourceHash, recipeHash) {
  return `${sourceHash.slice(0, 32)}-${recipeHash}`;
}

export function resolveCacheDir(cacheDir) {
  if (typeof cacheDir === "string" && cacheDir.trim()) {
    return cacheDir.trim();
  }
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg && xdg.trim() ? xdg.trim() : join(homedir(), ".cache");
  return join(base, "magpie-image-cache");
}

function memoryCost(entry) {
  if (entry.kind === "hit") {
    return typeof entry.data === "string" ? entry.data.length : 0;
  }
  return NEGATIVE_MEM_COST;
}

function computeEntryDataSha256(kind, sourceHash, data) {
  if (kind === "hit") {
    return sha256Hex(data);
  }
  return sha256Hex(`none:${sourceHash}`);
}

function validateParsedEntry(obj, expectedKey, expectedSourceHash) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.version !== ENTRY_VERSION) return null;
  if (expectedKey && obj.key !== expectedKey) return null;
  if (typeof obj.key !== "string" || !obj.key) return null;
  if (typeof obj.sourceHash !== "string" || obj.sourceHash.length !== 64) return null;
  if (expectedSourceHash && obj.sourceHash !== expectedSourceHash) return null;

  if (obj.kind === "hit") {
    if (typeof obj.mime !== "string" || !obj.mime) return null;
    if (typeof obj.data !== "string" || !obj.data) return null;
    if (typeof obj.bytes !== "number" || !Number.isFinite(obj.bytes) || obj.bytes <= 0) {
      return null;
    }
    if (typeof obj.dataSha256 !== "string") return null;
    if (computeEntryDataSha256("hit", obj.sourceHash, obj.data) !== obj.dataSha256) {
      return null;
    }
    return {
      kind: "hit",
      mime: obj.mime,
      data: obj.data,
      bytes: obj.bytes,
      sourceHash: obj.sourceHash,
      key: obj.key,
      createdAt: typeof obj.createdAt === "number" ? obj.createdAt : 0,
    };
  }

  if (obj.kind === "none") {
    if (typeof obj.dataSha256 !== "string") return null;
    if (computeEntryDataSha256("none", obj.sourceHash, "") !== obj.dataSha256) {
      return null;
    }
    return {
      kind: "none",
      sourceHash: obj.sourceHash,
      key: obj.key,
      createdAt: typeof obj.createdAt === "number" ? obj.createdAt : 0,
    };
  }

  return null;
}

async function atomicWriteFile(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (err) {
    try {
      await unlink(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

async function safeUnlink(filePath) {
  try {
    await unlink(filePath);
  } catch {
    // ignore ENOENT / unlink errors
  }
}

export class ImageCache {
  constructor(options = {}) {
    this.cacheDir = resolveCacheDir(options.cacheDir);
    this.entriesDir = join(this.cacheDir, "entries");
    this.indexPath = join(this.cacheDir, "index.json");

    this.diskCacheMaxBytes = options.diskCacheMaxBytes ?? 268435456;
    this.diskCacheEviction = options.diskCacheEviction === "fifo" ? "fifo" : "lru";
    this.diskCacheMaxEntryBytes = options.diskCacheMaxEntryBytes ?? 4194304;
    this.memoryCacheMaxBytes = options.memoryCacheMaxBytes ?? 33554432;
    this.flushIntervalMs = options.flushIntervalMs ?? 2000;
    this.debug = Boolean(options.debug);

    this._memory = new Map();
    this._memoryBytes = 0;

    this._diskIndex = null;
    this._diskInitPromise = null;
    this._diskLock = Promise.resolve();
    this._indexDirty = false;
    this._flushTimer = null;
    this._lastTs = 0;
    this._inFlight = new Map();
  }

  updateConfig(options = {}) {
    if (typeof options.diskCacheMaxBytes === "number") {
      this.diskCacheMaxBytes = options.diskCacheMaxBytes;
    }
    if (options.diskCacheEviction === "lru" || options.diskCacheEviction === "fifo") {
      this.diskCacheEviction = options.diskCacheEviction;
    }
    if (typeof options.diskCacheMaxEntryBytes === "number") {
      this.diskCacheMaxEntryBytes = options.diskCacheMaxEntryBytes;
    }
    if (typeof options.memoryCacheMaxBytes === "number") {
      this.memoryCacheMaxBytes = options.memoryCacheMaxBytes;
      this._evictMemory();
    }
    if (typeof options.debug === "boolean") {
      this.debug = options.debug;
    }
  }

  _log(...args) {
    if (this.debug) {
      console.error("[magpie-image-cache]", ...args);
    }
  }

  _now() {
    const now = Date.now();
    this._lastTs = now > this._lastTs ? now : this._lastTs + 1;
    return this._lastTs;
  }

  _entryPath(cacheKey) {
    const prefix = cacheKey.slice(0, 2);
    return join(this.entriesDir, prefix, `${cacheKey}.json`);
  }

  _withDiskLock(fn) {
    const run = this._diskLock.then(fn, fn);
    this._diskLock = run.catch(() => {});
    return run;
  }

  _setMemory(cacheKey, entry) {
    if (this.memoryCacheMaxBytes <= 0) return;
    const cost = memoryCost(entry);
    if (cost > this.memoryCacheMaxBytes) return;

    if (this._memory.has(cacheKey)) {
      const prev = this._memory.get(cacheKey);
      this._memoryBytes -= memoryCost(prev);
      this._memory.delete(cacheKey);
    }
    this._memory.set(cacheKey, entry);
    this._memoryBytes += cost;
    this._evictMemory();
  }

  _evictMemory() {
    if (this.memoryCacheMaxBytes <= 0) {
      this._memory.clear();
      this._memoryBytes = 0;
      return;
    }
    while (this._memoryBytes > this.memoryCacheMaxBytes && this._memory.size > 0) {
      const oldestKey = this._memory.keys().next().value;
      const oldest = this._memory.get(oldestKey);
      this._memory.delete(oldestKey);
      this._memoryBytes -= memoryCost(oldest);
    }
  }

  clearMemory() {
    this._memory.clear();
    this._memoryBytes = 0;
  }

  async _ensureDiskReady() {
    if (this._diskIndex) return this._diskIndex;
    if (!this._diskInitPromise) {
      this._diskInitPromise = this._withDiskLock(async () => {
        if (this._diskIndex) return this._diskIndex;
        return this._loadOrRebuildIndexLocked();
      }).catch((err) => {
        this._diskInitPromise = null;
        this._log("disk init error:", err?.message || err);
        return null;
      });
    }
    return this._diskInitPromise;
  }

  async _ensureDiskReadyLocked() {
    if (this._diskIndex) return this._diskIndex;
    return this._loadOrRebuildIndexLocked();
  }

  async _loadOrRebuildIndexLocked() {
    await mkdir(this.entriesDir, { recursive: true });
    let loaded = null;
    try {
      const raw = await readFile(this.indexPath, "utf8");
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === "object" &&
        parsed.version === INDEX_VERSION &&
        parsed.entries &&
        typeof parsed.entries === "object" &&
        !Array.isArray(parsed.entries)
      ) {
        let totalBytes = 0;
        let maxTs = 0;
        const cleanEntries = Object.create(null);
        let valid = true;

        for (const [key, meta] of Object.entries(parsed.entries)) {
          if (
            !meta ||
            typeof meta !== "object" ||
            meta.key !== key ||
            (meta.kind !== "hit" && meta.kind !== "none") ||
            typeof meta.size !== "number" ||
            !Number.isFinite(meta.size) ||
            meta.size < 0 ||
            typeof meta.createdAt !== "number" ||
            typeof meta.lastAccessedAt !== "number"
          ) {
            valid = false;
            break;
          }
          cleanEntries[key] = {
            key,
            kind: meta.kind,
            size: meta.size,
            mime: typeof meta.mime === "string" ? meta.mime : "",
            sourceHash: typeof meta.sourceHash === "string" ? meta.sourceHash : "",
            createdAt: meta.createdAt,
            lastAccessedAt: meta.lastAccessedAt,
          };
          totalBytes += meta.size;
          if (meta.createdAt > maxTs) maxTs = meta.createdAt;
          if (meta.lastAccessedAt > maxTs) maxTs = meta.lastAccessedAt;
        }

        if (valid) {
          loaded = {
            version: INDEX_VERSION,
            totalBytes,
            entries: cleanEntries,
          };
          if (maxTs > this._lastTs) this._lastTs = maxTs;
        }
      }
    } catch {
      // Missing or corrupted index.json -> rebuild from entries/
    }

    if (loaded) {
      this._diskIndex = loaded;
      if (this.diskCacheMaxBytes > 0 && this._diskIndex.totalBytes > this.diskCacheMaxBytes) {
        await this._evictDiskLocked(null);
        await this._writeIndexLocked();
      }
      return this._diskIndex;
    }

    return this._rebuildIndexLocked();
  }

  async _rebuildIndexLocked() {
    const entries = Object.create(null);
    let totalBytes = 0;
    let maxTs = 0;

    let prefixes = [];
    try {
      prefixes = await readdir(this.entriesDir, { withFileTypes: true });
    } catch {
      prefixes = [];
    }

    for (const dirent of prefixes) {
      if (!dirent.isDirectory()) continue;
      const subDir = join(this.entriesDir, dirent.name);
      let files = [];
      try {
        files = await readdir(subDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const fileEnt of files) {
        if (!fileEnt.isFile()) continue;
        const fullPath = join(subDir, fileEnt.name);
        if (!fileEnt.name.endsWith(".json")) {
          if (fileEnt.name.endsWith(".tmp")) {
            await safeUnlink(fullPath);
          }
          continue;
        }
        try {
          const [raw, st] = await Promise.all([readFile(fullPath, "utf8"), stat(fullPath)]);
          const parsed = JSON.parse(raw);
          const validated = validateParsedEntry(parsed, null, null);
          if (!validated) {
            await safeUnlink(fullPath);
            continue;
          }
          const createdAt = validated.createdAt || Math.trunc(st.mtimeMs) || Date.now();
          const lastAccessedAt = Math.max(createdAt, Math.trunc(st.atimeMs) || createdAt);
          entries[validated.key] = {
            key: validated.key,
            kind: validated.kind,
            size: st.size,
            mime: validated.kind === "hit" ? validated.mime : "",
            sourceHash: validated.sourceHash,
            createdAt,
            lastAccessedAt,
          };
          totalBytes += st.size;
          if (createdAt > maxTs) maxTs = createdAt;
          if (lastAccessedAt > maxTs) maxTs = lastAccessedAt;
        } catch {
          await safeUnlink(fullPath);
        }
      }
    }

    if (maxTs > this._lastTs) this._lastTs = maxTs;

    this._diskIndex = {
      version: INDEX_VERSION,
      totalBytes,
      entries,
    };

    if (this.diskCacheMaxBytes > 0 && this._diskIndex.totalBytes > this.diskCacheMaxBytes) {
      await this._evictDiskLocked(null);
    }

    try {
      await this._writeIndexLocked();
    } catch (err) {
      this._log("failed to persist rebuilt index:", err?.message || err);
    }

    return this._diskIndex;
  }

  async _writeIndexLocked() {
    if (!this._diskIndex) return;
    const payload = JSON.stringify(this._diskIndex);
    await atomicWriteFile(this.indexPath, payload);
    this._indexDirty = false;
  }

  _scheduleIndexFlush() {
    this._indexDirty = true;
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this.flush().catch((err) => {
        this._log("throttled index flush error:", err?.message || err);
      });
    }, this.flushIntervalMs);
    if (typeof this._flushTimer.unref === "function") {
      this._flushTimer.unref();
    }
  }

  _clearFlushTimer() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
  }

  async _evictDiskLocked(protectedKey) {
    if (!this._diskIndex || this.diskCacheMaxBytes <= 0) return;
    if (this._diskIndex.totalBytes <= this.diskCacheMaxBytes) return;

    const candidates = Object.values(this._diskIndex.entries).filter(
      (meta) => meta.key !== protectedKey
    );

    if (this.diskCacheEviction === "fifo") {
      candidates.sort(
        (a, b) => a.createdAt - b.createdAt || a.key.localeCompare(b.key)
      );
    } else {
      candidates.sort(
        (a, b) =>
          a.lastAccessedAt - b.lastAccessedAt ||
          a.createdAt - b.createdAt ||
          a.key.localeCompare(b.key)
      );
    }

    for (const meta of candidates) {
      if (this._diskIndex.totalBytes <= this.diskCacheMaxBytes) break;
      await safeUnlink(this._entryPath(meta.key));
      delete this._diskIndex.entries[meta.key];
      this._diskIndex.totalBytes = Math.max(0, this._diskIndex.totalBytes - meta.size);
    }
  }

  async _removeCorruptEntry(cacheKey) {
    await safeUnlink(this._entryPath(cacheKey));
    await this._withDiskLock(async () => {
      if (!this._diskIndex) return;
      const meta = this._diskIndex.entries[cacheKey];
      if (!meta) return;
      delete this._diskIndex.entries[cacheKey];
      this._diskIndex.totalBytes = Math.max(0, this._diskIndex.totalBytes - meta.size);
      try {
        await this._writeIndexLocked();
      } catch (err) {
        this._log("failed to persist index after self-heal:", err?.message || err);
      }
    });
  }

  async get(cacheKey, expectedSourceHash) {
    // L1 memory lookup
    const memEntry = this._memory.get(cacheKey);
    if (memEntry) {
      if (!expectedSourceHash || memEntry.sourceHash === expectedSourceHash) {
        this._memory.delete(cacheKey);
        this._memory.set(cacheKey, memEntry);
        if (this._diskIndex && this._diskIndex.entries[cacheKey]) {
          this._diskIndex.entries[cacheKey].lastAccessedAt = this._now();
          this._scheduleIndexFlush();
        }
        return memEntry;
      }
      // Collision protection
      this._memory.delete(cacheKey);
      this._memoryBytes -= memoryCost(memEntry);
    }

    if (this.diskCacheMaxBytes <= 0) return null;

    // L2 disk lookup
    const index = await this._ensureDiskReady();
    if (!index) return null;

    const meta = index.entries[cacheKey];
    if (!meta) return null;
    if (expectedSourceHash && meta.sourceHash && meta.sourceHash !== expectedSourceHash) {
      return null;
    }

    const filePath = this._entryPath(cacheKey);
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);
      const validated = validateParsedEntry(parsed, cacheKey, expectedSourceHash);
      if (!validated) {
        this._log("corrupt disk entry detected, self-healing:", cacheKey);
        await this._removeCorruptEntry(cacheKey);
        return null;
      }

      const result =
        validated.kind === "hit"
          ? {
              kind: "hit",
              mime: validated.mime,
              data: validated.data,
              bytes: validated.bytes,
              sourceHash: validated.sourceHash,
            }
          : {
              kind: "none",
              sourceHash: validated.sourceHash,
            };

      if (this._diskIndex && this._diskIndex.entries[cacheKey]) {
        this._diskIndex.entries[cacheKey].lastAccessedAt = this._now();
        this._scheduleIndexFlush();
      }

      this._setMemory(cacheKey, result);
      return result;
    } catch {
      this._log("unreadable disk entry detected, self-healing:", cacheKey);
      await this._removeCorruptEntry(cacheKey);
      return null;
    }
  }

  async set(cacheKey, entry) {
    if (!entry || (entry.kind !== "hit" && entry.kind !== "none")) return;

    const cleanEntry =
      entry.kind === "hit"
        ? {
            kind: "hit",
            mime: entry.mime,
            data: entry.data,
            bytes: entry.bytes,
            sourceHash: entry.sourceHash,
          }
        : {
            kind: "none",
            sourceHash: entry.sourceHash,
          };

    // L1 memory write
    this._setMemory(cacheKey, cleanEntry);

    // L2 disk write checks
    if (this.diskCacheMaxBytes <= 0 || this.diskCacheMaxEntryBytes <= 0) return;
    if (cleanEntry.kind === "hit" && cleanEntry.bytes > this.diskCacheMaxEntryBytes) {
      return;
    }

    const createdAt = this._now();
    const record =
      cleanEntry.kind === "hit"
        ? {
            version: ENTRY_VERSION,
            key: cacheKey,
            kind: "hit",
            sourceHash: cleanEntry.sourceHash,
            mime: cleanEntry.mime,
            bytes: cleanEntry.bytes,
            data: cleanEntry.data,
            dataSha256: computeEntryDataSha256("hit", cleanEntry.sourceHash, cleanEntry.data),
            createdAt,
          }
        : {
            version: ENTRY_VERSION,
            key: cacheKey,
            kind: "none",
            sourceHash: cleanEntry.sourceHash,
            dataSha256: computeEntryDataSha256("none", cleanEntry.sourceHash, ""),
            createdAt,
          };

    const serialized = JSON.stringify(record);
    const fileSize = Buffer.byteLength(serialized, "utf8");
    if (fileSize > this.diskCacheMaxBytes) {
      return;
    }

    try {
      await this._withDiskLock(async () => {
        await this._ensureDiskReadyLocked();
        if (!this._diskIndex) return;

        const filePath = this._entryPath(cacheKey);
        await atomicWriteFile(filePath, serialized);

        const prev = this._diskIndex.entries[cacheKey];
        if (prev) {
          this._diskIndex.totalBytes = Math.max(0, this._diskIndex.totalBytes - prev.size);
        }

        const ts = this._now();
        this._diskIndex.entries[cacheKey] = {
          key: cacheKey,
          kind: cleanEntry.kind,
          size: fileSize,
          mime: cleanEntry.kind === "hit" ? cleanEntry.mime : "",
          sourceHash: cleanEntry.sourceHash,
          createdAt: record.createdAt,
          lastAccessedAt: ts,
        };
        this._diskIndex.totalBytes += fileSize;

        if (this._diskIndex.totalBytes > this.diskCacheMaxBytes) {
          await this._evictDiskLocked(cacheKey);
        }

        this._clearFlushTimer();
        await this._writeIndexLocked();
      });
    } catch (err) {
      this._log("disk write error (ignored):", err?.message || err);
    }
  }

  async runInFlight(cacheKey, fn) {
    const existing = this._inFlight.get(cacheKey);
    if (existing) return existing;
    const promise = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (this._inFlight.get(cacheKey) === promise) {
          this._inFlight.delete(cacheKey);
        }
      });
    this._inFlight.set(cacheKey, promise);
    return promise;
  }

  async flush() {
    this._clearFlushTimer();
    if (!this._indexDirty || !this._diskIndex) return;
    try {
      await this._withDiskLock(async () => {
        if (!this._indexDirty || !this._diskIndex) return;
        await this._writeIndexLocked();
      });
    } catch (err) {
      this._log("flush error (ignored):", err?.message || err);
    }
  }

  async close() {
    await this.flush();
  }

  getStats() {
    return {
      cacheDir: this.cacheDir,
      memoryEntries: this._memory.size,
      memoryBytes: this._memoryBytes,
      diskEntries: this._diskIndex ? Object.keys(this._diskIndex.entries).length : 0,
      diskBytes: this._diskIndex ? this._diskIndex.totalBytes : 0,
    };
  }
}
