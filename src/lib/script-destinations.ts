/** Script text scanned per rendered sample. Above typical page-builder script weight, below the sample's 10 MiB resource budget. */
export const SCRIPT_SCAN_MAX_BYTES = 5 * 1024 * 1024;
/** Distinct external origins kept per rendered sample, so a script carrying a URL list cannot flood the report. */
export const SCRIPT_ORIGIN_LIMIT = 100;

/**
 * External origins named in a page's script code, deduplicated and sorted.
 * Named is all it means: an origin here was NOT observed receiving form data or
 * any other request. Obfuscated, runtime-assembled and server-side destinations
 * are not visible, so an empty list does not prove there are none.
 */
export interface ScriptDestinations {
  origins: string[];
  /** The byte or origin limit was hit, so more origins may exist. */
  truncated: boolean;
}

/** `type` values a browser runs: the JavaScript MIME types plus modules. Import maps, JSON and templates are data. */
const EXECUTABLE_TYPES = ['', 'module',
  'application/ecmascript', 'application/javascript', 'application/x-ecmascript', 'application/x-javascript',
  'text/ecmascript', 'text/javascript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2',
  'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5', 'text/jscript', 'text/livescript',
  'text/x-ecmascript', 'text/x-javascript'];
/** Executable inline scripts, for both the served document and the rendered DOM. */
export const INLINE_SCRIPT_SELECTOR = ['script:not([type]):not([src])',
  ...EXECUTABLE_TYPES.map((type) => `script[type="${type}" i]:not([src])`)].join(',');

/** Bounded, because an unbounded run is quadratic on a hostile page of backslashes. */
const ESCAPED_SLASH = /\\{1,8}(?:\/|u002f|x2f)/gi;
/** A quote, then an http(s) scheme and authority. An `xmlns` value is an identifier, not a destination; it is checked at the quote so whitespace runs stay linear. */
const URL_LITERAL = /(["'`])(?<!\bxmlns(?::[\w-]+)?\s*=\s*\\*["'`])\s*(https?:\/\/)([^\s"'`\\/?#<>]+)/gi;
/** W3C namespace identifiers such as `http://www.w3.org/2000/svg`. */
const W3C_NAMESPACE = /^http:\/\/www\.w3\.org\/(?:\d{4}|XML|ns)\//;
/** The literal is joined to more text, which could still be part of the host. */
const JOINED = /^["'`]\s*(?:\+|\.concat\()/;
const COMPLETE_HOST = /\.[^.:@]*[^.:@-](?::\d+)?$/;

/** The origin of one matched literal, or undefined when its host is not fully static. */
function literalOrigin(quote: string, scheme: string, authority: string, rest: string): string | undefined {
  // The host may continue past a text cut, an interpolation or a character escape.
  if (!rest || authority.includes('${') || /^\\+[ux0-7\r\n]/i.test(rest)) return undefined;
  if (/["'`]/.test(rest[0]) && rest[0] !== quote) return undefined;
  if (JOINED.test(rest) && !COMPLETE_HOST.test(authority)) return undefined;
  if (W3C_NAMESPACE.test(scheme + authority + rest)) return undefined;
  try {
    const url = new URL(scheme + authority);
    // Placeholders such as `{s}` and `*` survive URL parsing but name no host.
    return /^(?:[a-z0-9._-]+|\[[0-9a-f:.]+\])$/.test(url.hostname) ? url.origin : undefined;
  } catch { return undefined; }
}

/**
 * Read external origins from string literals that start with an absolute
 * http(s) URL. Text is only matched, never evaluated, and only origins leave
 * this function: script URLs can carry credentials.
 */
export function scriptDestinations(scripts: Iterable<string>, pageOrigin: string,
  { maxBytes = SCRIPT_SCAN_MAX_BYTES, maxOrigins = SCRIPT_ORIGIN_LIMIT } = {}): ScriptDestinations {
  const origins = new Set<string>();
  let remaining = maxBytes;
  let truncated = false;
  scan: for (const script of scripts) {
    const body = Buffer.from(script);
    if (body.length > remaining) truncated = true;
    const text = body.subarray(0, remaining).toString('utf8').replace(ESCAPED_SLASH, '/');
    remaining -= Math.min(body.length, remaining);
    for (const match of text.matchAll(URL_LITERAL)) {
      const end = match.index + match[0].length;
      const origin = literalOrigin(match[1], match[2].toLowerCase(), match[3], text.slice(end, end + 64));
      if (!origin || origin === pageOrigin || origins.has(origin)) continue;
      if (origins.size >= maxOrigins) { truncated = true; break scan; }
      origins.add(origin);
    }
    if (truncated) break;
  }
  return { origins: [...origins].sort(), truncated };
}
