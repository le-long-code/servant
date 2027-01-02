import { guessMimeType } from '../zip-vfs.mjs';
import { VfsError } from './errors.mjs';

export const MAGIC_SNIFF_BYTES = 512;

const ALLOWED_MIME_PREFIXES = [
  'text/',
  'image/',
  'audio/',
  'video/',
  'application/json',
  'application/pdf',
  'application/zip',
  'application/gzip',
  'application/xml',
  'application/yaml',
  'application/wasm',
  'application/octet-stream',
];

export const BLOCKED_ACTIVE_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/javascript',
  'application/javascript',
]);

export const INLINE_SAFE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
]);

export const DEFAULT_DISALLOWED_EXTENSIONS = [
  '.php', '.phtml', '.phar',
  '.html', '.htm', '.xhtml', '.svg',
  '.js', '.mjs', '.cjs',
  '.exe', '.dll', '.sh', '.bat', '.cmd', '.ps1',
];

const BLOCKED_EXECUTABLE_MIMES = new Set([
  'application/x-elf',
  'application/x-msdownload',
  'application/x-mach-binary',
]);

const BINARY_VERIFY_PREFIXES = [
  'image/',
  'audio/',
  'video/',
  'application/pdf',
  'application/zip',
  'application/gzip',
];

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export function normalizeBaseMime(rawMime) {
  return String(rawMime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
}

export function isActiveWebMime(rawMime) {
  return BLOCKED_ACTIVE_MIMES.has(normalizeBaseMime(rawMime));
}

function hasPrefixBytes(buf, bytes) {
  if (buf.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buf[i] !== bytes[i]) return false;
  }
  return true;
}

/**
 * Zero-dependency magic-byte signature detector for multimedia, documents,
 * archives, active web markup, and executable binaries.
 */
export function detectMimeFromMagicBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return null;
  }

  // Executables (reject on media upload)
  if (hasPrefixBytes(buf, [0x7f, 0x45, 0x4c, 0x46])) return 'application/x-elf';
  if (hasPrefixBytes(buf, [0x4d, 0x5a])) return 'application/x-msdownload';
  if (
    hasPrefixBytes(buf, [0xfe, 0xed, 0xfa, 0xce]) ||
    hasPrefixBytes(buf, [0xfe, 0xed, 0xfa, 0xcf]) ||
    hasPrefixBytes(buf, [0xcf, 0xfa, 0xed, 0xfe]) ||
    hasPrefixBytes(buf, [0xce, 0xfa, 0xed, 0xfe]) ||
    hasPrefixBytes(buf, [0xca, 0xfe, 0xba, 0xbe])
  ) {
    return 'application/x-mach-binary';
  }

  // Images
  if (hasPrefixBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (hasPrefixBytes(buf, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (hasPrefixBytes(buf, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || hasPrefixBytes(buf, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) {
    return 'image/gif';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF') {
    const riffKind = buf.subarray(8, 12).toString('ascii');
    if (riffKind === 'WEBP') return 'image/webp';
    if (riffKind === 'WAVE') return 'audio/wav';
  }
  if (hasPrefixBytes(buf, [0x42, 0x4d])) return 'image/bmp';
  if (hasPrefixBytes(buf, [0x00, 0x00, 0x01, 0x00])) return 'image/x-icon';
  if (hasPrefixBytes(buf, [0x49, 0x49, 0x2a, 0x00]) || hasPrefixBytes(buf, [0x4d, 0x4d, 0x00, 0x2a])) return 'image/tiff';

  // Documents & archives
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  if (
    hasPrefixBytes(buf, [0x50, 0x4b, 0x03, 0x04]) ||
    hasPrefixBytes(buf, [0x50, 0x4b, 0x05, 0x06]) ||
    hasPrefixBytes(buf, [0x50, 0x4b, 0x07, 0x08])
  ) {
    return 'application/zip';
  }
  if (hasPrefixBytes(buf, [0x1f, 0x8b])) return 'application/gzip';

  // WebM / Matroska
  if (hasPrefixBytes(buf, [0x1a, 0x45, 0xdf, 0xa3])) return 'video/webm';

  // Audio
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') return 'audio/ogg';
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'fLaC') return 'audio/flac';
  if (buf.length >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') return 'audio/mpeg';
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] === 0xfb || buf[1] === 0xf3 || buf[1] === 0xf2)) {
    return 'audio/mpeg';
  }

  // ISO BMFF (MP4 / MOV / AVIF / HEIC)
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii').toLowerCase();
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'mif1') return 'image/heic';
    if (brand === 'qt  ') return 'video/quicktime';
    if (brand === 'm4a ') return 'audio/mp4';
    return 'video/mp4';
  }

  // Active web markup sniffing (strip UTF-8 BOM + whitespace)
  const headText = buf
    .subarray(0, MAGIC_SNIFF_BYTES)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();
  if (/^<svg[\s>/]/i.test(headText) || (/^<\?xml/i.test(headText) && /<svg[\s>/]/i.test(headText))) {
    return 'image/svg+xml';
  }
  if (/^<!doctype\s+html[\s>/]/i.test(headText) || /^<html[\s>/]/i.test(headText) || /^<script[\s>/]/i.test(headText)) {
    return 'text/html';
  }

  return null;
}

/**
 * Zero-dependency image dimension parser supporting PNG, GIF, JPEG (SOF*), and WebP (VP8/VP8L/VP8X).
 * Returns { width, height } or null when unknown/truncated.
 */
export function parseImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) {
    return null;
  }

  // PNG: 8-byte signature + 4-byte length + 'IHDR' + 4-byte width + 4-byte height
  if (buf.length >= 24 && hasPrefixBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    if (buf.subarray(12, 16).toString('ascii') === 'IHDR') {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    return null;
  }

  // GIF: 'GIF87a' / 'GIF89a' + uint16LE width + uint16LE height
  if (hasPrefixBytes(buf, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || hasPrefixBytes(buf, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width > 0 && height > 0) return { width, height };
    return null;
  }

  // WebP: RIFF....WEBP followed by VP8X, VP8L, or VP8 chunk
  if (buf.length >= 25 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const b1 = buf[21];
      const b2 = buf[22];
      const b3 = buf[23];
      const b4 = buf[24];
      const width = 1 + (((b2 & 0x3f) << 8) | b1);
      const height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === 'VP8 ' && buf.length >= 30) {
      if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      }
    }
    return null;
  }

  // JPEG: scan segments for SOF marker
  if (hasPrefixBytes(buf, [0xff, 0xd8])) {
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buf.length) break;
      const marker = buf[offset];
      offset += 1;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        continue;
      }
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2) break;
      if (JPEG_SOF_MARKERS.has(marker)) {
        if (offset + 7 <= buf.length) {
          const height = buf.readUInt16BE(offset + 3);
          const width = buf.readUInt16BE(offset + 5);
          if (width > 0 && height > 0) return { width, height };
        }
        return null;
      }
      if (marker === 0xda) {
        break;
      }
      offset += segLen;
    }
  }

  return null;
}

function areMimesCompatible(declaredBase, detectedBase) {
  if (declaredBase === detectedBase) return true;
  if (declaredBase === 'image/jpg' && detectedBase === 'image/jpeg') return true;
  if ((declaredBase === 'video/mp4' || declaredBase === 'video/quicktime' || declaredBase === 'video/x-m4v') &&
      (detectedBase === 'video/mp4' || detectedBase === 'video/quicktime')) {
    return true;
  }
  if ((declaredBase === 'audio/mp4' || declaredBase === 'audio/x-m4a') &&
      (detectedBase === 'audio/mp4' || detectedBase === 'video/mp4')) {
    return true;
  }
  if ((declaredBase === 'audio/mp3' || declaredBase === 'audio/mpeg') && detectedBase === 'audio/mpeg') {
    return true;
  }
  if ((declaredBase === 'audio/x-wav' || declaredBase === 'audio/wave') && detectedBase === 'audio/wav') {
    return true;
  }
  if (declaredBase === 'video/x-matroska' && detectedBase === 'video/webm') {
    return true;
  }
  return false;
}

export function validateMimeType(rawMime, filePath) {
  const mime = String(rawMime || guessMimeType(filePath)).trim().toLowerCase();
  const base = normalizeBaseMime(mime);
  if (!base || !ALLOWED_MIME_PREFIXES.some((prefix) => base.startsWith(prefix))) {
    throw new VfsError('MIME_NOT_ALLOWED', `Disallowed MIME type: ${mime}`, 415);
  }
  return mime;
}

export function validateMediaContent({ headerBuf, declaredMime, filePath, strictMedia = false }) {
  const mime = validateMimeType(declaredMime, filePath);
  const declaredBase = normalizeBaseMime(mime);
  const detectedMime = detectMimeFromMagicBytes(headerBuf);

  if (strictMedia && BLOCKED_ACTIVE_MIMES.has(declaredBase)) {
    throw new VfsError(
      'ACTIVE_CONTENT_BLOCKED',
      `Active web MIME type is blocked for multimedia upload: ${declaredBase}`,
      415
    );
  }

  if (detectedMime && BLOCKED_EXECUTABLE_MIMES.has(detectedMime)) {
    if (strictMedia || declaredBase !== 'application/octet-stream') {
      throw new VfsError(
        'EXECUTABLE_REJECTED',
        `Executable binary signature detected (${detectedMime}) and rejected`,
        415
      );
    }
  }

  if (detectedMime && BLOCKED_ACTIVE_MIMES.has(detectedMime)) {
    if (strictMedia || BINARY_VERIFY_PREFIXES.some((prefix) => declaredBase.startsWith(prefix))) {
      throw new VfsError(
        'ACTIVE_CONTENT_BLOCKED',
        `Active web markup signature detected (${detectedMime}) and blocked`,
        415
      );
    }
  }

  const requiresBinaryCheck = BINARY_VERIFY_PREFIXES.some((prefix) => declaredBase.startsWith(prefix));
  if (requiresBinaryCheck) {
    if (!detectedMime || !areMimesCompatible(declaredBase, detectedMime)) {
      throw new VfsError(
        'MIME_MISMATCH',
        `Declared MIME type "${declaredBase}" does not match file signature "${detectedMime || 'unknown'}"`,
        415
      );
    }
    return { mimeType: mime, detectedMime, magicVerified: true };
  }

  if (detectedMime && declaredBase === 'application/octet-stream') {
    return { mimeType: detectedMime, detectedMime, magicVerified: true };
  }

  return {
    mimeType: mime,
    detectedMime: detectedMime || null,
    magicVerified: Boolean(detectedMime),
  };
}
