import { fetchSourceHttp } from './source-http.js';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync } from 'fs';
import { createHash } from 'crypto';
import { sourceRequestContext } from '../source-request-governor.js';
import { basename, extname, join, resolve } from 'path';
import { pipeline } from 'stream/promises';
import {
  assertPublicHttpUrl,
  BodyTooLargeError,
  MAX_DOWNLOAD_BYTES,
  MAX_REDIRECTS,
} from './safe-fetch.js';
import { sourceSessionCookieHeader } from '../browser-kit/browser-kit.js';
import { BROWSER_IMAGE_ACCEPT, sourceUserAgent } from '../browser-kit/source-identity.js';
import { Transform } from 'stream';
import { isRiskySvg, rasterizeSvg } from './svg-raster.js';
import { moveExclusive, openExclusive } from './exclusive-file.js';

export interface DownloadResult {
  url: string;
  localPath: string | null;
  filename: string | null;
  error: string | null;
  bytes: number;
  /** True when a fetched SVG contains <use>/<defs> (Safe SVG sanitizer risk). Only set with opts.svgRaster. */
  svgRisky?: boolean;
  /** Local path of the rasterized PNG sibling for a fetched SVG. Only set with opts.svgRaster. */
  rasterPath?: string;
  /** Why PNG rasterization failed (non-fatal — the SVG download itself succeeded). */
  rasterError?: string;
}

export interface DownloadMediaOpts {
  /** Asset-original acquisition must not negotiate away alpha or upgrade a rendition. */
  preserveOriginal?: boolean;
  /** Absolute acquisition deadline, including the response body. */
  deadline?: number;
  /** Cancellation when the capture's deadline moves earlier. */
  signal?: AbortSignal;
  /** Alternate address for this image, not a second file identity. */
  preferredUrl?: string;
  /**
   * Rasterize a PNG sibling (and run the risky <use>/<defs> scan) for fetched
   * SVGs. Opt-in: only the media-LIBRARY download path (extraction loop in
   * adapters/shared.ts) wants this — theme-asset/CSS fetchers (carry paths,
   * watch-runner) bypass the WP media library and must not pay a Chromium
   * launch per run.
   */
  svgRaster?: boolean;
}

const MAX_FILENAME_BYTES = 255;

// Keep a filename within the filesystem's 255-byte name limit. Names that fit
// are returned unchanged; longer ones keep a truncated base, a short hash of
// `hashSource` (stable and collision-safe), and the extension.
export function boundFilename(name: string, hashSource: string = name, maxBytes: number = MAX_FILENAME_BYTES): string {
  if (Buffer.byteLength(name, 'utf8') <= maxBytes) return name;
  const ext = extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  const suffix = `-${createHash('sha256').update(hashSource).digest('hex').slice(0, 12)}`;
  const extension = Buffer.byteLength(ext + suffix, 'utf8') < maxBytes ? ext : '';
  const available = maxBytes - Buffer.byteLength(suffix + extension, 'utf8');
  let truncated = '';
  for (const char of extension ? base : name) {
    if (Buffer.byteLength(truncated + char, 'utf8') > available) break;
    truncated += char;
  }
  return `${truncated}${suffix}${extension}`;
}

/**
 * Seed a `safeFilename` name map with the files already in a media directory.
 * This is a naming hint only; exclusive filesystem operations arbitrate collisions.
 */
export function existingMediaNames(dir: string): Map<string, number> {
  return new Map(existsSync(dir) ? readdirSync(dir).map((name) => [name, 1] as [string, number]) : []);
}

export function safeFilename(filename: string, seenNames: Map<string, number>): string {
  if (!filename) {
    filename = `image-${Date.now()}`;
  }
  filename = boundFilename(filename);

  if (!seenNames.has(filename)) {
    seenNames.set(filename, 1);
    return filename;
  }

  const ext = extname(filename);
  const base = ext ? filename.slice(0, -ext.length) : filename;

  let count = (seenNames.get(filename) as number) + 1;
  let candidate = boundFilename(ext ? `${base}-${count}${ext}` : `${base}-${count}`);

  // Ensure generated name doesn't collide with an existing original filename
  while (seenNames.has(candidate)) {
    count++;
    candidate = boundFilename(ext ? `${base}-${count}${ext}` : `${base}-${count}`);
  }

  seenNames.set(filename, count);
  seenNames.set(candidate, 1);
  return candidate;
}

export function resolveMediaPath(filename: string, outputDir: string): string {
  const resolvedDir = resolve(outputDir) + '/';
  const resolved = resolve(outputDir, filename);
  if (!resolved.startsWith(resolvedDir) && resolved !== resolve(outputDir)) {
    throw new Error(`Path traversal detected: ${filename}`);
  }
  return resolved;
}

// Some CDNs encode image transforms directly in the URL path after a `/:/`
// segment marker (e.g. GoDaddy W+M's img1.wsimg.com: `/isteam/ip/<uuid>/
// <filename>.jpg/:/rs=w:4000,cg:true`). The real filename lives in the segment
// *before* `/:/`, not after. basename(pathname) returns the transform spec
// which is useless as a filename. Detect the marker and use the preceding
// segment instead.
// Make a derived filename safe for the download→WP-upload→serve→rewrite chain.
// Spaces and %-encoding (common in Wix CDN paths like `logo%20white.png`) break
// the served path and the source→local rewrite match, so slugify the base
// (decode first, then spaces/unsafe chars → '-') while preserving the extension.
export function sanitizeMediaFilename(name: string): string {
  if (!name) return name;
  let decoded = name;
  try { decoded = decodeURIComponent(name); } catch { /* malformed escape — keep raw */ }
  const ext = extname(decoded);
  const base = ext ? decoded.slice(0, -ext.length) : decoded;
  const safeBase = base
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '') || 'image';
  const safeExt = ext.replace(/[^a-zA-Z0-9.]/g, '');
  return boundFilename(`${safeBase}${safeExt}`, name);
}

export function deriveFilenameFromUrl(urlObj: URL): string {
  const path = urlObj.pathname;
  const marker = path.indexOf('/:/');
  const effectivePath = marker >= 0 ? path.slice(0, marker) : path;
  return sanitizeMediaFilename(basename(effectivePath));
}

/** Cap on an upgraded image's longest edge — keeps retina upscaling from pulling
 *  multi-megapixel originals for a small slot. */
const MEDIA_UPGRADE_MAX_DIM = 2000;

/**
 * Upgrade a CDN image URL to a higher-resolution variant for crisp (retina)
 * rendering, WITHOUT changing the derived filename or the URL's identity as a
 * map key (the caller still keys media on the ORIGINAL url; only the fetched
 * BYTES are higher-res). Returns the url unchanged when no rule applies.
 *
 * Platform rule — Wix (`static.wixstatic.com`): the served size is encoded in the
 * `/v1/{fill,fit,crop}/…w_W,h_H,…/` transform, and the captured URL carries the
 * small DISPLAY size (e.g. w_679,h_381), so the downloaded file is low-res and
 * looks soft when shown at 1× on a HiDPI display. We scale w_/h_ by 2× (both by
 * the SAME factor so the fill aspect/crop is preserved), capped at
 * MEDIA_UPGRADE_MAX_DIM. NOTE: stripping the transform does NOT help — the bare
 * media URL serves a small default variant, so a larger fill is required.
 */
export function upgradeMediaUrl(url: string): string {
  try {
    const u = new URL(url);
    if (!u.hostname.endsWith('wixstatic.com')) return url;
    // Target the LAST w_/h_ pair — the OUTPUT (fill/fit) dimensions. In a
    // `/v1/crop/x,y,w,h/fill/w,h/` URL the FIRST w_/h_ are the crop REGION
    // coords (relative to the master); scaling those pushes the crop out of
    // bounds and the CDN returns a garbage fragment. The output dims are always
    // last in Wix's path order, and for a plain `/fill/w,h/` URL the last pair
    // is the only pair, so this is correct in both shapes.
    const wMatches = [...u.pathname.matchAll(/\bw_(\d+)/g)];
    const hMatches = [...u.pathname.matchAll(/\bh_(\d+)/g)];
    if (wMatches.length === 0 && hMatches.length === 0) return url;
    const w = wMatches.length ? Number(wMatches[wMatches.length - 1][1]) : 0;
    const h = hMatches.length ? Number(hMatches[hMatches.length - 1][1]) : 0;
    const longest = Math.max(w, h);
    if (!longest) return url;
    const scale = Math.min(2, MEDIA_UPGRADE_MAX_DIM / longest);
    if (scale <= 1) return url; // already at/above the cap — leave it
    // Replace only the LAST occurrence of each (greedy `.*` consumes earlier
    // crop-region coords, leaving them untouched).
    u.pathname = u.pathname
      .replace(/^(.*)\bw_(\d+)/, (_m, pre: string, d: string) => `${pre}w_${Math.round(Number(d) * scale)}`)
      .replace(/^(.*)\bh_(\d+)/, (_m, pre: string, d: string) => `${pre}h_${Math.round(Number(d) * scale)}`);
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Strip a charset suffix and map a bare `woff2` token (some font CDNs omit
 * the `font/` type) onto `font/woff2`. Shared by extension mapping and the
 * store-time payload allowlist.
 */
export function canonicalMediaContentType(contentType: string): string {
  const ct = contentType.toLowerCase().split(';')[0].trim();
  return ct === 'woff2' ? 'font/woff2' : ct;
}

// Media kinds this fetch path actually stores: images (incl. SVG), audio,
// video, fonts, plus `application/octet-stream` (CDNs often send that for
// woff2) and the legacy `application/font-*` / `application/x-font-*` types.
// `text/html` and other documents are not media and must not be stored.
const SUPPORTED_MEDIA_CONTENT_TYPE =
  /^(?:image\/|audio\/|video\/|font\/|application\/(?:font|x-font|font-woff|octet-stream))/i;

export function isSupportedMediaContentType(contentType: string): boolean {
  const ct = canonicalMediaContentType(contentType);
  return ct.length > 0 && SUPPORTED_MEDIA_CONTENT_TYPE.test(ct);
}

function looksLikeHtml(bytes: Buffer): boolean {
  const head = bytes.toString('utf8').replace(/^\uFEFF/, '').trimStart().slice(0, 64).toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html') || /^<(?:head|body)[\s>/]/.test(head);
}

// Map common media content-types to file extensions. Used when the URL
// provides no extension (e.g. `/isteam/getty/<numeric-id>`).
export function extensionFromContentType(contentType: string): string {
  const ct = canonicalMediaContentType(contentType);
  switch (ct) {
    case 'image/jpeg': case 'image/jpg': return '.jpg';
    case 'image/png': return '.png';
    case 'image/gif': return '.gif';
    case 'image/webp': return '.webp';
    case 'image/avif': return '.avif';
    case 'image/svg+xml': return '.svg';
    case 'image/bmp': return '.bmp';
    case 'image/tiff': return '.tiff';
    case 'image/x-icon': case 'image/vnd.microsoft.icon': return '.ico';
    case 'application/pdf': return '.pdf';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': return '.docx';
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': return '.xlsx';
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation': return '.pptx';
    case 'application/gzip': return '.gz';
    case 'application/x-7z-compressed': return '.7z';
    case 'application/zip': return '.zip';
    case 'application/rtf': return '.rtf';
    case 'text/plain': return '.txt';
    case 'video/mp4': return '.mp4';
    case 'video/webm': return '.webm';
    case 'video/ogg': return '.ogv';
    case 'audio/mpeg': return '.mp3';
    case 'audio/ogg': return '.ogg';
    case 'audio/wav': return '.wav';
    case 'font/woff2': case 'application/font-woff2': return '.woff2';
    case 'font/woff': case 'application/font-woff': return '.woff';
    case 'font/ttf': case 'application/x-font-ttf': return '.ttf';
    case 'font/otf': case 'application/x-font-otf': return '.otf';
    default: return '';
  }
}

/** Whether two image extensions name the same format (`.jpeg` and `.JPG` do). */
function sameImageFormat(a: string, b: string): boolean {
  const aliases: Record<string, string> = { '.jpeg': '.jpg', '.tif': '.tiff' };
  const canonical = (ext: string) => aliases[ext.toLowerCase()] ?? ext.toLowerCase();
  return canonical(a) === canonical(b);
}

const FONT_EXT_RE = /\.(woff2|woff|ttf|otf|eot)(?:[?#]|$)/i;

/**
 * Whether a URL points at a font file (by extension or a Wix `/ufonts/` path).
 * Fonts belong in the reconstructed theme's `assets/fonts/` (the carry path downloads
 * them there), not the WP media library — so the extraction media loop skips them.
 * Letting fonts into the media pipeline also mangles their CSS `url()` into
 * localhost-absolute uploads URLs via the media rewrite (the leak carry-fonts.ts then
 * has to copy back out).
 */
export function isFontUrl(url: string): boolean {
  return FONT_EXT_RE.test(url) || /\/ufonts\//i.test(url);
}

/**
 * SSRF-safe media fetch: validates the (attacker-controlled) media URL and
 * every redirect target against internal hosts, follows redirects manually
 * (capped), and returns the final Response for streaming. Throws on a blocked
 * host or too-many-redirects.
 *
 * Some sources gate every asset behind a session only their tokenized ENTRY
 * url establishes (a preview-protected host, a tokenized share link) — the
 * capture pipeline's browser navigation harvests that session (see
 * sourceContextOptions in browser-kit.ts) and this fetch presents it back,
 * recomputed for EACH hop's own origin so a redirect off the source can't
 * receive credentials meant only for it.
 */
async function fetchMediaResponse(rawUrl: string, preserveOriginal = false, deadline?: number, cancellation?: AbortSignal): Promise<Response> {
  const cutoff = deadline === undefined ? cancellation : AbortSignal.any([
    AbortSignal.timeout(Math.max(1, Math.min(2 ** 31 - 1, deadline - Date.now()))),
    ...(cancellation ? [cancellation] : []),
  ]);
  let currentUrl = assertPublicHttpUrl(rawUrl).toString();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const cookie = await sourceSessionCookieHeader(new URL(currentUrl).origin);
    const request = () => fetchSourceHttp(currentUrl, {
      signal: cutoff ? AbortSignal.any([cutoff, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
      redirect: 'manual',
      headers: { 'User-Agent': sourceUserAgent(), accept: preserveOriginal ? '*/*' : BROWSER_IMAGE_ACCEPT, ...(cookie ? { cookie } : {}) },
    });
    const governor = sourceRequestContext.getStore()?.forOrigin(currentUrl);
    const res = governor ? (await governor.run(request, { category: preserveOriginal ? 'asset-original' : 'subresource', signal: cutoff, attribution: { phase: 'media', url: currentUrl } })).response : await request();
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      try { await res.body?.cancel(); } catch { /* ignore */ }
      if (!location) throw new Error(`redirect ${res.status} with no Location header`);
      if (hop === MAX_REDIRECTS) throw new Error(`too many redirects (> ${MAX_REDIRECTS})`);
      // Re-validate every redirect target so a public URL can't 302 internal.
      currentUrl = assertPublicHttpUrl(new URL(location, currentUrl).toString()).toString();
      continue;
    }
    return res;
  }
  throw new Error(`too many redirects (> ${MAX_REDIRECTS})`);
}

/**
 * Raster outcome per downloaded SVG local path, so a later byte-identical
 * duplicate (content-hash dedup) can inherit the ORIGINAL's PNG-sibling fields
 * instead of leaving its stub raster-blind. Module-level on purpose: the
 * seenHashes map is caller-owned and string-valued, and entries are a few
 * hundred bytes per unique SVG per process — bounded by run size.
 */
const svgExtrasByLocalPath = new Map<string, Pick<DownloadResult, 'svgRisky' | 'rasterPath' | 'rasterError'>>();

/** Signature identification is followed by real decode before a record is verified. */
export function imageContentType( bytes: Buffer ): string | undefined {
  if ( bytes.subarray( 0, 8 ).equals( Buffer.from( [ 137, 80, 78, 71, 13, 10, 26, 10 ] ) ) ) return 'image/png';
  if ( bytes[ 0 ] === 255 && bytes[ 1 ] === 216 && bytes[ 2 ] === 255 ) return 'image/jpeg';
  if ( /^GIF8[79]a$/.test( bytes.toString( 'ascii', 0, 6 ) ) ) return 'image/gif';
  if ( bytes.toString( 'ascii', 0, 4 ) === 'RIFF' && bytes.toString( 'ascii', 8, 12 ) === 'WEBP' ) return 'image/webp';
  if ( bytes.toString( 'ascii', 4, 8 ) === 'ftyp' && /avif|avis/.test( bytes.toString( 'ascii', 8, 32 ) ) ) return 'image/avif';
  if ( /^(?:\s*<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)?<svg[\s>]/i.test( bytes.toString( 'utf8' ).trimStart() ) ) return 'image/svg+xml';
  return undefined;
}

export async function downloadMedia(
  url: string,
  outputDir: string,
  seenNames: Map<string, number>,
  seenHashes?: Map<string, string>,
  opts?: DownloadMediaOpts,
): Promise<DownloadResult> {
  const download = async () => {
    if (opts?.preferredUrl && opts.preferredUrl !== url) {
      const preferred = await downloadMediaOnce(url, outputDir, seenNames, seenHashes, opts, opts.preferredUrl);
      if (preferred.localPath) return preferred;
      if (opts.signal?.aborted || (opts.deadline !== undefined && Date.now() >= opts.deadline)) {
        return { ...preferred, error: 'resource acquisition deadline reached' };
      }
    }
    return downloadMediaOnce(url, outputDir, seenNames, seenHashes, opts);
  };
  // Cache the whole attempt under the original, not its transport address.
  const cache = sourceRequestContext.getStore()?.originals;
  if (!cache || !opts?.preserveOriginal) return download();
  const key = JSON.stringify([url, outputDir]);
  let pending = cache.get(key);
  if (!pending) {
    pending = download();
    cache.set(key, pending);
  }
  return pending;
}

async function downloadMediaOnce(
  url: string,
  outputDir: string,
  seenNames: Map<string, number>,
  seenHashes?: Map<string, string>,
  opts?: DownloadMediaOpts,
  preferredUrl?: string,
): Promise<DownloadResult> {
  let response: Response | undefined;
  let staging: string | undefined;
  try {
    // assertPublicHttpUrl (inside fetchMediaResponse) is the SSRF gate; parse
    // here only to derive the filename. Reject non-http(s)/internal up front so
    // the filename derivation never runs on a blocked URL.
    const urlObj = assertPublicHttpUrl(url);
    // No fabricated extension: a root/empty path used to become `image-<ts>.jpg`,
    // which then skipped the content-type gate and stored HTML as a "successful" image.
    let rawFilename = deriveFilenameFromUrl(urlObj) || `image-${Date.now()}`;

    mkdirSync(outputDir, { recursive: true });

    // Fetch a higher-resolution variant when the CDN URL carries a small display
    // size (e.g. Wix fill transforms), but keep the filename/key derived from the
    // ORIGINAL url so the source→local rewrite map stays consistent. No-op for
    // URLs without a known upgrade rule.
    response = await fetchMediaResponse(preferredUrl ?? (opts?.preserveOriginal ? url : upgradeMediaUrl(url)), opts?.preserveOriginal, opts?.deadline, opts?.signal);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    // Reject an over-size body via Content-Length before streaming a byte.
    const contentLength = response.headers.get('content-length');
    if (contentLength) {
      const declared = Number(contentLength);
      if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        throw new BodyTooLargeError(
          `media body ${declared} bytes exceeds max ${MAX_DOWNLOAD_BYTES} (Content-Length)`,
        );
      }
    }

    // Validate the payload against the media kinds this pipeline stores
    // (image/audio/video/font, plus octet-stream for oddly-typed fonts). A
    // homepage HTML response used to slip through when the URL had no
    // basename — we fabricated `image-<ts>.jpg` and then trusted that
    // extension, storing megabytes of HTML as a "successful" image.
    const rawContentType = response.headers.get('content-type') || '';
    const contentType = canonicalMediaContentType(rawContentType);
    if (!opts?.preserveOriginal && contentType && !isSupportedMediaContentType(contentType)) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      throw new Error(`non-media content-type "${rawContentType}" for ${url}`);
    }

    // If the derived filename has no extension, add one from the response
    // content-type. Skipped entirely for URLs that already carried a real
    // filename like `follow_guidelines.jpg`.
    //
    // Extension-less URLs are how page-builder CDNs (Replo's
    // assets.replocdn.com, Shogun, image-resizing proxies) serve images — the
    // path is a bare id with the format negotiated via content-type. We accept
    // those, but REJECT an extension-less response whose content-type does not
    // map to a media extension so a stray octet-stream page can't land in the
    // media library as junk bytes. (URLs that already carry a real media
    // extension keep it; only their format may be corrected below.)
    const urlExtension = extname(rawFilename);
    const negotiatedExtension = extensionFromContentType(contentType);
    if (!urlExtension) {
      if (!negotiatedExtension && !opts?.preserveOriginal) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        throw new Error(`non-media content-type "${rawContentType || 'unknown'}" for ${url}`);
      }
      rawFilename = `${rawFilename}${negotiatedExtension}`;
    } else if (negotiatedExtension && !sameImageFormat(urlExtension, negotiatedExtension)) {
      // Content negotiation (the Accept header above) can return a different
      // format than the URL names — e.g. AVIF for a `.png` transform URL. Name
      // the file by the bytes that arrived so WordPress types it correctly.
      rawFilename = `${rawFilename.slice(0, -urlExtension.length)}${negotiatedExtension}`;
    }

    const nextPath = () => resolveMediaPath(safeFilename(rawFilename, seenNames), outputDir);
    // Rejected alternate responses must not claim the original's filename.
    if (preferredUrl) staging = mkdtempSync(join(outputDir, '.preferred-media-'));
    const stagedPath = staging && join(staging, 'image');
    const { path: downloadedPath, value: fd } = openExclusive(stagedPath ? () => stagedPath : nextPath);

    // Stream to disk with a running byte counter so a body that lies about (or
    // omits) Content-Length still can't fill the disk — abort + delete the
    // partial file if the cap is exceeded. Keep the first bytes so a body that
    // claims to be media (or omits Content-Type) but is actually HTML can be
    // rejected after the stream without a second disk read.
    let written = 0;
    let head = Buffer.alloc(0);
    const sizeGuard = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        written += chunk.length;
        if (head.length < 512) {
          head = Buffer.concat([head, chunk]).subarray(0, 512);
        }
        if (written > MAX_DOWNLOAD_BYTES) {
          cb(new BodyTooLargeError(`media body exceeds max ${MAX_DOWNLOAD_BYTES} bytes (streamed)`));
          return;
        }
        cb(null, chunk);
      },
    });
    const fileStream = createWriteStream(downloadedPath, { fd });
    try {
      await pipeline(response.body as unknown as NodeJS.ReadableStream, sizeGuard, fileStream);
    } catch (streamErr) {
      // Remove the partial file on any streaming failure (size cap or otherwise).
      try { unlinkSync(downloadedPath); } catch { /* ignore */ }
      throw streamErr;
    }

    if (looksLikeHtml(head)) {
      try { unlinkSync(downloadedPath); } catch { /* ignore */ }
      throw new Error(
        `non-media HTML payload (content-type "${rawContentType || 'unknown'}") for ${url}`,
      );
    }

    if (preferredUrl && !imageContentType(head) && !imageContentType(readFileSync(downloadedPath))) {
      throw new Error('preferred address did not return image bytes'); // failure-class: operational
    }
    const destPath = staging ? moveExclusive(downloadedPath, nextPath) : downloadedPath;
    const filename = basename(destPath);

    // Deduplicate byte-identical files by content hash. The buffer is kept so
    // the SVG raster step below can scan it without a second disk read.
    let fileBytes: Buffer | null = null;
    if (seenHashes) {
      fileBytes = readFileSync(destPath);
      const hash = createHash('sha256').update(fileBytes).digest('hex');
      const existing = seenHashes.get(hash);
      if (existing) {
        // Duplicate — remove the new file and return the existing path. No NEW
        // raster needed: the first download of these bytes already produced
        // the PNG sibling — carry its raster fields onto THIS result too, so
        // the deduped URL's stub records the REAL sibling path. (Install-time
        // basename derivation cannot be trusted instead: a name collision can
        // suffix-bump the original's sibling to `-2.png`, and deriving
        // `<base>.png` then silently picks up an unrelated asset's file.)
        try { unlinkSync(destPath); } catch { /* ignore */ }
        const original = svgExtrasByLocalPath.get(existing);
        return { url, localPath: existing, filename: basename(existing), error: null, bytes: 0, ...original };
      }
      seenHashes.set(hash, destPath);
    }

    // SVG survival (opt-in, media-library path only): scan for Safe-SVG-risky
    // <use>/<defs> constructs and rasterize a PNG sibling that install-time
    // routing can substitute when the SVG can't land in the library. Wrapped
    // so NO failure here (read, scan, raster) can fail the completed fetch.
    let svgExtras: Pick<DownloadResult, 'svgRisky' | 'rasterPath' | 'rasterError'> | undefined;
    if (opts?.svgRaster && extname(filename).toLowerCase() === '.svg') {
      try {
        const svgBytes = fileBytes ?? readFileSync(destPath);
        const svgRisky = isRiskySvg(svgBytes);
        // Sibling name: same basename + .png, deduped through the shared
        // seenNames map so a DIFFERENT asset already named `<base>.png` pushes
        // the sibling to the standard -2 suffix.
        const ext = extname(filename);
        const pngFilename = safeFilename(`${filename.slice(0, -ext.length)}.png`, seenNames);
        const pngPath = resolveMediaPath(pngFilename, outputDir);
        // rasterizeSvg bounds its own browser calls and never throws — a
        // frozen raster browser degrades to rasterError, not a hung loop.
        const raster = await rasterizeSvg(destPath, pngPath);
        svgExtras = raster.ok
          ? { svgRisky, rasterPath: raster.path ?? pngPath }
          : { svgRisky, rasterError: raster.error };
      } catch (rasterErr) {
        svgExtras = { rasterError: (rasterErr as Error).message };
      }
      // Remember the raster outcome by local path so a later byte-identical
      // duplicate (dedup hit above) inherits the original's sibling fields.
      if (svgExtras) svgExtrasByLocalPath.set(destPath, svgExtras);
    }

    const bytes = statSync(destPath).size;
    return { url, localPath: destPath, filename, error: null, bytes, ...svgExtras };
  } catch (err) {
    // A response rejected before its body was read (an HTTP error status, a
    // failed file open) still holds a paused undici parser. If the source then
    // closes the socket, Node 22's undici fails `assert(!this.paused)` in a
    // socket handler and the process exits, so release it here.
    if (response && !response.bodyUsed) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
    }
    return { url, localPath: null, filename: null, error: (err as Error).message, bytes: 0 };
  } finally {
    if (staging) {
      try { rmSync(staging, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    }
  }
}
