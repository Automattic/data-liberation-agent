import type { PlatformAdapter } from '../../types.js';
import { detection } from './detection.js';
import { discover } from './discover.js';
import { providerCreditRules } from '../../lib/source-cleanup.js';
import { preserveGoDaddyMapMarkers } from './maps.js';

/** Preserve the date exposed only through GoDaddy's runtime blog model. */
async function preservePublicationEvidence(page: import('playwright').Page): Promise<void> {
  await page.evaluate(() => {
    const post = (window as typeof window & {
      _BLOG_DATA?: { post?: { publishedDate?: unknown } };
    })._BLOG_DATA?.post;
    const publishedDate = post?.publishedDate;
    if (typeof publishedDate !== 'string' || Number.isNaN(Date.parse(publishedDate))) return;
    if (document.head.querySelector('meta[property="article:published_time"]')) return;
    const meta = document.createElement('meta');
    meta.setAttribute('property', 'article:published_time');
    meta.setAttribute('content', publishedDate);
    document.head.appendChild(meta);
  });
}

// ---------------------------------------------------------------------------
// Re-exports
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// The adapter
// ---------------------------------------------------------------------------

export const godaddyWmAdapter: PlatformAdapter = {
  id: 'godaddy-wm',
  detection,
  discover,
  // Membership sites list their account screens (sign-in, reset, sign-up) under
  // /m/ in the sitemap. They are platform forms, not owner content.
  routeScope: (sourceUrl) => ({
    origin: new URL(sourceUrl).origin,
    pathPrefixes: ['/'],
    excludedPathPrefixes: ['/m'],
  }),
  liberation: {
    cleanupRules: [
      { id: 'godaddy-freemium-acquisition', category: 'source-attribution', selector: '[data-freemium-ad="true"]' },
      // Website Builder 7 places an image-only "Powered by WebsiteBuilder"
      // badge in an absolutely positioned canvas element; its link carries
      // the `wsb_badge` tracking source. No credit text, so match the link.
      {
        id: 'godaddy-website-builder-badge', category: 'source-attribution',
        selector: '.wsb-element-image:has(a[href*="wsb_badge"]),a[href*="secureserver.net"][href*="wsb_badge"]',
      },
      // Airo sites render a "Powered by" paragraph plus an SVG-only link whose
      // host is the broken `www.null`; the brand is only in aria-label/SVG, so
      // the provider credit rule misses it. Match GoDaddy's data-aid markers
      // and the website-builder `isc=pwugc` tracking link.
      {
        id: 'godaddy-airo-powered-by', category: 'source-attribution',
        selector: '[data-aid="FOOTER_POWERED_BY_AIRO_RENDERED"],[data-aid="FOOTER_POWERED_BY_AIRO_RENDERED_LINK"],a[href*="/websites/website-builder"][href*="isc=pwugc"]',
      },
      ...providerCreditRules('godaddy', ['godaddy.com'], 'GoDaddy'),
    ],
    beforeSerialize: async (page) => {
      await preservePublicationEvidence(page);
      await preserveGoDaddyMapMarkers(page);
    },
  },
};
