export const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export const ALLOWED_AUDIO_MIMES = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/mp4",
  "audio/x-m4a",
  "audio/m4a",
  "audio/ogg",
  "audio/webm",
  "audio/flac",
  "video/webm",
]);

export const ALLOWED_AUDIO_EXTENSIONS = new Set([
  "mp3",
  "wav",
  "m4a",
  "ogg",
  "webm",
  "flac",
  "mp4",
]);

/**
 * Verifies image file magic bytes against declared MIME type so spoofed
 * payloads (such as HTML/SVG or executables renamed to .png) are rejected.
 */
export function isValidImageMagicBytes(
  bytes: Uint8Array,
  mimeType: string
): boolean {
  if (bytes.length < 12) return false;

  switch (mimeType) {
    case "image/png":
      return (
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47 &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a
      );
    case "image/jpeg":
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/gif":
      return (
        bytes[0] === 0x47 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x38 &&
        (bytes[4] === 0x37 || bytes[4] === 0x39) &&
        bytes[5] === 0x61
      );
    case "image/webp":
      return (
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50
      );
    default:
      return false;
  }
}

export function isValidAudioMagicBytes(
  bytes: Uint8Array,
  fileName: string,
  mimeType: string
): boolean {
  if (bytes.length < 4) return false;
  const normalizedMime = mimeType.split(";")[0].trim().toLowerCase();
  const ext = fileName.includes(".")
    ? fileName.split(".").pop()?.trim().toLowerCase() ?? ""
    : "";

  // If a filename extension is present, it must match the audio allowlist
  if (ext && !ALLOWED_AUDIO_EXTENSIONS.has(ext)) {
    return false;
  }

  const isId3Mp3 =
    bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
  const isMpegFrameSync =
    bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
  const isWav =
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45;
  const isOgg =
    bytes[0] === 0x4f &&
    bytes[1] === 0x67 &&
    bytes[2] === 0x67 &&
    bytes[3] === 0x53;
  const isFlac =
    bytes[0] === 0x66 &&
    bytes[1] === 0x4c &&
    bytes[2] === 0x61 &&
    bytes[3] === 0x43;
  const isWebm =
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3;
  const isMp4OrM4a =
    bytes.length >= 8 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70;

  if (normalizedMime === "audio/mpeg" || normalizedMime === "audio/mp3") {
    return isId3Mp3 || isMpegFrameSync;
  }
  if (
    normalizedMime === "audio/wav" ||
    normalizedMime === "audio/x-wav" ||
    normalizedMime === "audio/wave"
  ) {
    return isWav;
  }
  if (normalizedMime === "audio/ogg") {
    return isOgg;
  }
  if (normalizedMime === "audio/flac") {
    return isFlac;
  }
  if (normalizedMime === "audio/webm" || normalizedMime === "video/webm") {
    return isWebm;
  }
  if (
    normalizedMime === "audio/mp4" ||
    normalizedMime === "audio/x-m4a" ||
    normalizedMime === "audio/m4a"
  ) {
    return isMp4OrM4a;
  }

  // Fallback for application/octet-stream or missing MIME: require both allowed extension and valid audio header
  return (
    ALLOWED_AUDIO_EXTENSIONS.has(ext) &&
    (isId3Mp3 || isMpegFrameSync || isWav || isOgg || isFlac || isWebm || isMp4OrM4a)
  );
}

export function isAllowedAudioUpload(
  fileName: string,
  mimeType: string
): boolean {
  const normalizedMime = mimeType.split(";")[0].trim().toLowerCase();
  const ext = fileName.includes(".")
    ? fileName.split(".").pop()?.trim().toLowerCase() ?? ""
    : "";

  // Reject inconsistent non-audio extensions even if MIME claims audio/*
  if (ext && !ALLOWED_AUDIO_EXTENSIONS.has(ext)) {
    return false;
  }

  if (normalizedMime && ALLOWED_AUDIO_MIMES.has(normalizedMime)) {
    return true;
  }
  if (!normalizedMime || normalizedMime === "application/octet-stream") {
    return ALLOWED_AUDIO_EXTENSIONS.has(ext);
  }
  return false;
}
