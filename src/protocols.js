const WHITESPACE_RE = /\s/;
const WHITESPACE_GLOBAL_RE = /\s+/g;
const BASE64_VALID_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function parseDataUrl(url) {
  if (typeof url !== "string" || url.length < 18) return null;
  if (url.slice(0, 5).toLowerCase() !== "data:") return null;
  const commaIdx = url.indexOf(",");
  if (commaIdx === -1 || commaIdx > 256) return null;
  const header = url.slice(5, commaIdx);
  const segments = header.split(";").map((s) => s.trim().toLowerCase());
  if (segments.length < 2 || !segments.includes("base64")) return null;
  const mime = segments[0];
  if (!mime || !mime.startsWith("image/")) return null;
  const data = url.slice(commaIdx + 1);
  if (!data) return null;
  return { mime, data };
}

export function formatDataUrl(mime, data) {
  return `data:${mime};base64,${data}`;
}

export function normalizeBase64(raw) {
  if (typeof raw !== "string") return "";
  if (!WHITESPACE_RE.test(raw)) return raw;
  return raw.replace(WHITESPACE_GLOBAL_RE, "");
}

export function estimateBase64Bytes(cleanB64) {
  if (typeof cleanB64 !== "string" || cleanB64.length === 0) return 0;
  const len = cleanB64.length;
  let padding = 0;
  if (len >= 2 && cleanB64.charCodeAt(len - 1) === 61 /* '=' */) {
    padding = cleanB64.charCodeAt(len - 2) === 61 ? 2 : 1;
  }
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

export function decodeBase64Strict(cleanB64) {
  if (typeof cleanB64 !== "string" || cleanB64.length === 0) return null;
  if (cleanB64.length % 4 === 1) return null;
  if (!BASE64_VALID_RE.test(cleanB64)) return null;
  try {
    const buf = Buffer.from(cleanB64, "base64");
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

function selectItems(arr, includeHistory) {
  if (!Array.isArray(arr) || arr.length === 0) return [];
  return includeHistory ? arr : [arr[arr.length - 1]];
}

function scanResponsesPartList(parts, slots) {
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    if (part.type !== "input_image") continue;
    if (typeof part.image_url === "string") {
      const parsed = parseDataUrl(part.image_url);
      if (parsed) {
        slots.push({
          mime: parsed.mime,
          rawData: parsed.data,
          apply(newMime, newData) {
            part.image_url = formatDataUrl(newMime, newData);
          },
        });
      }
    } else if (
      part.image_url &&
      typeof part.image_url === "object" &&
      typeof part.image_url.url === "string"
    ) {
      const parsed = parseDataUrl(part.image_url.url);
      if (parsed) {
        slots.push({
          mime: parsed.mime,
          rawData: parsed.data,
          apply(newMime, newData) {
            part.image_url.url = formatDataUrl(newMime, newData);
          },
        });
      }
    }
  }
}

function scanResponses(body, options, slots) {
  const items = selectItems(body.input, options.includeHistory);
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (options.skipErrorResults && (item.is_error === true || item.status === "failed")) {
      continue;
    }
    if (Array.isArray(item.content)) {
      scanResponsesPartList(item.content, slots);
    }
    if (Array.isArray(item.output)) {
      scanResponsesPartList(item.output, slots);
    }
  }
}

function scanChat(body, options, slots) {
  const messages = selectItems(body.messages, options.includeHistory);
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (options.skipErrorResults && msg.is_error === true) {
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue;
      if (part.type !== "image_url") continue;
      if (typeof part.image_url === "string") {
        const parsed = parseDataUrl(part.image_url);
        if (parsed) {
          slots.push({
            mime: parsed.mime,
            rawData: parsed.data,
            apply(newMime, newData) {
              part.image_url = formatDataUrl(newMime, newData);
            },
          });
        }
      } else if (
        part.image_url &&
        typeof part.image_url === "object" &&
        typeof part.image_url.url === "string"
      ) {
        const parsed = parseDataUrl(part.image_url.url);
        if (parsed) {
          slots.push({
            mime: parsed.mime,
            rawData: parsed.data,
            apply(newMime, newData) {
              part.image_url.url = formatDataUrl(newMime, newData);
            },
          });
        }
      }
    }
  }
}

function scanAnthropicParts(parts, options, slots, depth = 0) {
  if (!Array.isArray(parts) || depth > 4) return;
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    if (
      part.type === "image" &&
      part.source &&
      typeof part.source === "object" &&
      part.source.type === "base64" &&
      typeof part.source.media_type === "string" &&
      typeof part.source.data === "string"
    ) {
      const mime = part.source.media_type.trim().toLowerCase();
      if (mime.startsWith("image/") && part.source.data.length > 0) {
        slots.push({
          mime,
          rawData: part.source.data,
          apply(newMime, newData) {
            part.source.media_type = newMime;
            part.source.data = newData;
          },
        });
      }
    } else if (part.type === "tool_result") {
      if (options.skipErrorResults && part.is_error === true) {
        continue;
      }
      if (Array.isArray(part.content)) {
        scanAnthropicParts(part.content, options, slots, depth + 1);
      }
    }
  }
}

function scanAnthropic(body, options, slots) {
  const messages = selectItems(body.messages, options.includeHistory);
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (Array.isArray(msg.content)) {
      scanAnthropicParts(msg.content, options, slots, 0);
    }
  }
}

function scanGeminiParts(parts, options, slots, depth = 0) {
  if (!Array.isArray(parts) || depth > 4) return;
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    if (
      part.inlineData &&
      typeof part.inlineData === "object" &&
      typeof part.inlineData.mimeType === "string" &&
      typeof part.inlineData.data === "string"
    ) {
      const mime = part.inlineData.mimeType.trim().toLowerCase();
      if (mime.startsWith("image/") && part.inlineData.data.length > 0) {
        slots.push({
          mime,
          rawData: part.inlineData.data,
          apply(newMime, newData) {
            part.inlineData.mimeType = newMime;
            part.inlineData.data = newData;
          },
        });
      }
    } else if (
      part.inline_data &&
      typeof part.inline_data === "object" &&
      typeof part.inline_data.mime_type === "string" &&
      typeof part.inline_data.data === "string"
    ) {
      const mime = part.inline_data.mime_type.trim().toLowerCase();
      if (mime.startsWith("image/") && part.inline_data.data.length > 0) {
        slots.push({
          mime,
          rawData: part.inline_data.data,
          apply(newMime, newData) {
            part.inline_data.mime_type = newMime;
            part.inline_data.data = newData;
          },
        });
      }
    }

    const fr = part.functionResponse || part.function_response;
    if (fr && typeof fr === "object") {
      if (options.skipErrorResults && (fr.is_error === true || fr.isError === true)) {
        continue;
      }
      if (Array.isArray(fr.parts)) {
        scanGeminiParts(fr.parts, options, slots, depth + 1);
      }
    }
  }
}

function scanGemini(body, options, slots) {
  const contents = selectItems(body.contents, options.includeHistory);
  for (const content of contents) {
    if (!content || typeof content !== "object") continue;
    if (Array.isArray(content.parts)) {
      scanGeminiParts(content.parts, options, slots, 0);
    }
  }
}

export function scanProtocolImages(protocol, body, options) {
  const slots = [];
  if (!body || typeof body !== "object" || typeof protocol !== "string") {
    return slots;
  }
  const p = protocol.trim().toLowerCase();
  switch (p) {
    case "responses":
      scanResponses(body, options, slots);
      break;
    case "chat":
      scanChat(body, options, slots);
      break;
    case "anthropic":
      scanAnthropic(body, options, slots);
      break;
    case "gemini":
      scanGemini(body, options, slots);
      break;
    default:
      break;
  }
  return slots;
}
