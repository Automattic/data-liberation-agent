// src/lib/screenshot/css-url-media.ts
//
// Scan CSS for url(...) media refs to feed media discovery: returns absolute
// http(s) background/font URLs, skipping data:/blob:, relative refs, and
// known CDN font hosts (which are re-linked, not uploaded). Deduped.
//
import { cssUrlTokens } from '../css-url-escapes.js';

export function extractCssMediaUrls(css: string, cdnFontHosts: string[]): string[] {
  const out = new Set<string>();
  for (const token of cssUrlTokens(css)) {
    const u = token.url.trim();
    if (!/^https?:\/\//i.test(u)) continue;
    try {
      if (cdnFontHosts.some((h) => new URL(u).hostname.endsWith(h))) continue;
    } catch { continue; }
    out.add(u);
  }
  return [...out];
}
