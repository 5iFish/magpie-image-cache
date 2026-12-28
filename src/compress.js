import sharp from "sharp";

// Limit libvips internal threading and disable unbounded operation cache for low-memory containers.
sharp.concurrency(1);
sharp.cache(false);

const LIMIT_INPUT_PIXELS = 64000000;

export function getEncoderVersions() {
  return {
    sharp: String(sharp.versions?.sharp || "unknown"),
    vips: String(sharp.versions?.vips || "unknown"),
  };
}

export function normalizeMime(mime) {
  if (typeof mime !== "string") return "";
  const lower = mime.trim().toLowerCase();
  if (lower === "image/jpg") return "image/jpeg";
  return lower;
}

export function isSupportedInputMime(mime, options) {
  const m = normalizeMime(mime);
  if (m === "image/png" || m === "image/jpeg" || m === "image/gif") return true;
  if (m === "image/webp") return Boolean(options?.compressWebp);
  return false;
}

export function isPngBuffer(buf) {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

export function isApngBuffer(buf) {
  if (!isPngBuffer(buf)) return false;
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    if (type === "acTL") return true;
    if (type === "IDAT" || type === "IEND") return false;
    const nextOffset = offset + 12 + chunkLen;
    if (nextOffset <= offset || nextOffset > buf.length) return false;
    offset = nextOffset;
  }
  return false;
}

export function isJpegBuffer(buf) {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

export function isGifBuffer(buf) {
  if (buf.length < 6) return false;
  const sig = buf.toString("ascii", 0, 6);
  return sig === "GIF87a" || sig === "GIF89a";
}

export function isWebpBuffer(buf) {
  if (buf.length < 12) return false;
  return (
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  );
}

export async function compressImage(inputBuf, mime, cleanInputB64, options) {
  if (!Buffer.isBuffer(inputBuf) || inputBuf.length === 0) {
    return { kind: "skip", reason: "empty_buffer" };
  }

  const m = normalizeMime(mime);
  if (m === "image/png") {
    if (!isPngBuffer(inputBuf)) return { kind: "skip", reason: "invalid_magic" };
    if (!options.compressAnimated && isApngBuffer(inputBuf)) {
      return { kind: "skip", reason: "animated" };
    }
  } else if (m === "image/jpeg") {
    if (!isJpegBuffer(inputBuf)) return { kind: "skip", reason: "invalid_magic" };
  } else if (m === "image/gif") {
    if (!isGifBuffer(inputBuf)) return { kind: "skip", reason: "invalid_magic" };
  } else if (m === "image/webp") {
    if (!options.compressWebp) return { kind: "skip", reason: "webp_disabled" };
    if (!isWebpBuffer(inputBuf)) return { kind: "skip", reason: "invalid_magic" };
  } else {
    return { kind: "skip", reason: "unsupported_mime" };
  }

  const meta = await sharp(inputBuf, {
    failOn: "none",
    limitInputPixels: LIMIT_INPUT_PIXELS,
  }).metadata();

  if (
    (m === "image/gif" || m === "image/webp") &&
    !options.compressAnimated &&
    (meta.pages ?? 1) > 1
  ) {
    return { kind: "skip", reason: "animated" };
  }

  let pipeline = sharp(inputBuf, {
    failOn: "none",
    limitInputPixels: LIMIT_INPUT_PIXELS,
  }).rotate();

  if (options.maxEdge > 0) {
    pipeline = pipeline.resize({
      width: options.maxEdge,
      height: options.maxEdge,
      fit: "inside",
      withoutEnlargement: true,
    });
  }

  const hasAlpha = Boolean(meta.hasAlpha);
  let outMime;

  if (options.outputFormat === "jpeg") {
    if (hasAlpha && options.alphaFlatten) {
      pipeline = pipeline.flatten({ background: options.alphaBg });
    }
    pipeline = pipeline.jpeg({ quality: options.quality, mozjpeg: true });
    outMime = "image/jpeg";
  } else if (options.outputFormat === "webp") {
    pipeline = pipeline.webp({ quality: options.quality });
    outMime = "image/webp";
  } else {
    // "auto"
    if (!hasAlpha) {
      pipeline = pipeline.jpeg({ quality: options.quality, mozjpeg: true });
      outMime = "image/jpeg";
    } else if (options.alphaFlatten) {
      pipeline = pipeline
        .flatten({ background: options.alphaBg })
        .jpeg({ quality: options.quality, mozjpeg: true });
      outMime = "image/jpeg";
    } else {
      pipeline = pipeline.webp({ quality: options.quality });
      outMime = "image/webp";
    }
  }

  const outputBuf = await pipeline.toBuffer();
  const inputBytes = inputBuf.length;
  const outputBytes = outputBuf.length;
  const maxAllowedBytes = inputBytes * (1 - options.minSavingsPercent / 100);

  if (outputBytes <= maxAllowedBytes) {
    const outputB64 = outputBuf.toString("base64");
    if (outputB64.length < cleanInputB64.length) {
      return {
        kind: "hit",
        mime: outMime,
        data: outputB64,
        bytes: outputBytes,
      };
    }
  }

  return { kind: "none" };
}
