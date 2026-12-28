export const DEFAULT_OPTIONS = Object.freeze({
  enabled: true,
  protocols: Object.freeze(["responses"]),
  agents: Object.freeze([]),
  models: Object.freeze([]),
  includeHistory: true,
  skipErrorResults: true,

  minBytes: 524288,
  minSavingsPercent: 5,
  maxEdge: 1568,
  outputFormat: "jpeg",
  quality: 82,
  alphaFlatten: true,
  alphaBg: "#ffffff",
  compressWebp: true,
  compressAnimated: false,

  cacheDir: "",
  diskCacheMaxBytes: 268435456,
  diskCacheEviction: "lru",
  diskCacheMaxEntryBytes: 4194304,
  memoryCacheMaxBytes: 33554432,
  negativeCacheEnabled: true,

  gatewayTimeoutMs: 15000,
  selfTimeoutMs: 12000,
  concurrency: 1,
  debug: false,
});

const VALID_OUTPUT_FORMATS = new Set(["jpeg", "webp", "auto"]);
const VALID_EVICTIONS = new Set(["lru", "fifo"]);
const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const RGB_COLOR_RE = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(\s*,\s*(0|1|0?\.\d+))?\s*\)$/i;
const NAMED_COLOR_RE = /^[a-zA-Z]{3,24}$/;

function toBool(value, fallback) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return fallback;
}

function toInt(value, fallback, min, max) {
  let num = value;
  if (typeof num === "string") {
    const trimmed = num.trim();
    if (!trimmed) return fallback;
    num = Number(trimmed);
  }
  if (typeof num !== "number" || !Number.isFinite(num)) return fallback;
  const intVal = Math.trunc(num);
  if (intVal < min) return min;
  if (intVal > max) return max;
  return intVal;
}

function toNumber(value, fallback, min, max) {
  let num = value;
  if (typeof num === "string") {
    const trimmed = num.trim();
    if (!trimmed) return fallback;
    num = Number(trimmed);
  }
  if (typeof num !== "number" || !Number.isFinite(num)) return fallback;
  if (num < min) return min;
  if (num > max) return max;
  return num;
}

function toStringList(value, fallback, { lower = true, fallbackOnEmptyString = false } = {}) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      if (typeof item !== "string") continue;
      const cleaned = lower ? item.trim().toLowerCase() : item.trim();
      if (cleaned) out.push(cleaned);
    }
    return out;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return fallbackOnEmptyString ? [...fallback] : [];
    }
    const out = trimmed
      .split(",")
      .map((s) => (lower ? s.trim().toLowerCase() : s.trim()))
      .filter(Boolean);
    if (out.length === 0 && fallbackOnEmptyString) {
      return [...fallback];
    }
    return out;
  }
  return [...fallback];
}

function normalizeOutputFormat(value) {
  if (typeof value !== "string") return DEFAULT_OPTIONS.outputFormat;
  const cleaned = value.trim().toLowerCase();
  if (cleaned === "jpg") return "jpeg";
  return VALID_OUTPUT_FORMATS.has(cleaned) ? cleaned : DEFAULT_OPTIONS.outputFormat;
}

function normalizeEviction(value) {
  if (typeof value !== "string") return DEFAULT_OPTIONS.diskCacheEviction;
  const cleaned = value.trim().toLowerCase();
  return VALID_EVICTIONS.has(cleaned) ? cleaned : DEFAULT_OPTIONS.diskCacheEviction;
}

function normalizeColor(value) {
  if (typeof value !== "string") return DEFAULT_OPTIONS.alphaBg;
  const trimmed = value.trim();
  if (!trimmed) return DEFAULT_OPTIONS.alphaBg;
  if (HEX_COLOR_RE.test(trimmed) || RGB_COLOR_RE.test(trimmed) || NAMED_COLOR_RE.test(trimmed)) {
    return trimmed;
  }
  return DEFAULT_OPTIONS.alphaBg;
}

function normalizeCacheDir(value) {
  if (typeof value !== "string") return DEFAULT_OPTIONS.cacheDir;
  return value.trim();
}

export function normalizeOptions(raw) {
  const src = raw && typeof raw === "object" ? raw : {};

  return {
    enabled: toBool(src.enabled, DEFAULT_OPTIONS.enabled),
    protocols: toStringList(src.protocols, DEFAULT_OPTIONS.protocols, {
      lower: true,
      fallbackOnEmptyString: true,
    }),
    agents: toStringList(src.agents, DEFAULT_OPTIONS.agents, {
      lower: true,
      fallbackOnEmptyString: false,
    }),
    models: toStringList(src.models, DEFAULT_OPTIONS.models, {
      lower: false,
      fallbackOnEmptyString: false,
    }),
    includeHistory: toBool(src.includeHistory, DEFAULT_OPTIONS.includeHistory),
    skipErrorResults: toBool(src.skipErrorResults, DEFAULT_OPTIONS.skipErrorResults),

    minBytes: toInt(src.minBytes, DEFAULT_OPTIONS.minBytes, 0, 104857600),
    minSavingsPercent: toNumber(src.minSavingsPercent, DEFAULT_OPTIONS.minSavingsPercent, 0, 99),
    maxEdge: toInt(src.maxEdge, DEFAULT_OPTIONS.maxEdge, 0, 16384),
    outputFormat: normalizeOutputFormat(src.outputFormat),
    quality: toInt(src.quality, DEFAULT_OPTIONS.quality, 1, 100),
    alphaFlatten: toBool(src.alphaFlatten, DEFAULT_OPTIONS.alphaFlatten),
    alphaBg: normalizeColor(src.alphaBg),
    compressWebp: toBool(src.compressWebp, DEFAULT_OPTIONS.compressWebp),
    compressAnimated: toBool(src.compressAnimated, DEFAULT_OPTIONS.compressAnimated),

    cacheDir: normalizeCacheDir(src.cacheDir),
    diskCacheMaxBytes: toInt(src.diskCacheMaxBytes, DEFAULT_OPTIONS.diskCacheMaxBytes, 0, 107374182400),
    diskCacheEviction: normalizeEviction(src.diskCacheEviction),
    diskCacheMaxEntryBytes: toInt(
      src.diskCacheMaxEntryBytes,
      DEFAULT_OPTIONS.diskCacheMaxEntryBytes,
      0,
      1073741824
    ),
    memoryCacheMaxBytes: toInt(
      src.memoryCacheMaxBytes,
      DEFAULT_OPTIONS.memoryCacheMaxBytes,
      0,
      1073741824
    ),
    negativeCacheEnabled: toBool(src.negativeCacheEnabled, DEFAULT_OPTIONS.negativeCacheEnabled),

    gatewayTimeoutMs: toInt(src.gatewayTimeoutMs, DEFAULT_OPTIONS.gatewayTimeoutMs, 1000, 300000),
    selfTimeoutMs: toInt(src.selfTimeoutMs, DEFAULT_OPTIONS.selfTimeoutMs, 50, 300000),
    concurrency: toInt(src.concurrency, DEFAULT_OPTIONS.concurrency, 1, 16),
    debug: toBool(src.debug, DEFAULT_OPTIONS.debug),
  };
}

export function matchesProtocol(protocol, allowedProtocols) {
  if (!Array.isArray(allowedProtocols) || allowedProtocols.length === 0) return false;
  if (typeof protocol !== "string") return false;
  const p = protocol.trim().toLowerCase();
  if (!p) return false;
  if (allowedProtocols.includes("*")) return true;
  return allowedProtocols.includes(p);
}

export function matchesAgent(agent, allowedAgents) {
  if (!Array.isArray(allowedAgents) || allowedAgents.length === 0) return true;
  if (allowedAgents.includes("*")) return true;
  if (typeof agent !== "string") return false;
  const a = agent.trim().toLowerCase();
  if (!a) return false;
  return allowedAgents.includes(a);
}

function wildcardToRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

export function matchesModel(model, allowedModels) {
  if (!Array.isArray(allowedModels) || allowedModels.length === 0) return true;
  if (typeof model !== "string") return false;
  const m = model.trim();
  if (!m) return false;
  const mLower = m.toLowerCase();
  for (const pattern of allowedModels) {
    if (typeof pattern !== "string" || !pattern) continue;
    const pLower = pattern.toLowerCase();
    if (pLower === "*" || pLower === mLower) return true;
    if (pLower.includes("*")) {
      if (wildcardToRegex(pattern).test(m)) return true;
    }
  }
  return false;
}
