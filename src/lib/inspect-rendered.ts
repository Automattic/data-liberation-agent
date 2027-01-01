import { PASSWORD_FIELD } from './access-gate.js';
import * as cheerio from 'cheerio';
import { isNonDocumentUrl } from './extraction/sitemap.js';
import type { Browser, Page } from 'playwright';
import { desktopContextOptions, launchChromium, sourceSessionCookieHeader } from './browser-kit/browser-kit.js';
import { createSourceContext } from './browser-kit/source-identity.js';
import { safeFetch, assertPublicHttpUrl } from './media-fetch/safe-fetch.js';
import { SOURCE_CAPABILITY_VOCABULARY } from './diagnostics/schemas.js';
import { INLINE_SCRIPT_SELECTOR, SCRIPT_SCAN_MAX_BYTES, scriptDestinations, type ScriptDestinations } from './script-destinations.js';

/**
 * The capability vocabulary is a public contract, not an implementation
 * detail. A destination publishes coverage against these names, and a caller
 * joins the two to decide whether a source can land there. Members may be
 * added under a new vocabulary version; removing or repurposing one is a
 * breaking change, because someone's acceptance policy is keyed on it.
 */
export const SOURCE_CAPABILITIES = ['booking', 'commerce', 'dialogs', 'embeds', 'events', 'forms', 'media', 'membership', 'navigation'] as const;
/**
 * HTML document ceiling for inspect. Page-builder homepages routinely exceed
 * 2 MB (a 2.9 MB Wix events page was rejected before any detector ran). 10 MB
 * sits above observed documents and below the 25 MB process-wide download cap.
 */
export const INSPECT_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
/** Document links kept from one rendered sample's navigation inventory. */
const NAVIGATION_LIMIT = 100;
/** Same-origin links read from one rendered page before media is filtered out. */
const LINK_LIMIT = 1000;
/** Per-asset ceiling inside a rendered inspect sample. */
export const INSPECT_ASSET_MAX_BYTES = 2 * 1024 * 1024;
/**
 * Rendered requests fetched from one origin at once. Node fetches every request
 * a sample makes, so Chromium's own per-host connection limit never applies,
 * and a page with dozens of stylesheets opened one connection per stylesheet
 * at once. Servers with a per-client connection limit reset those connections
 * and then refuse the client for minutes, which also fails the capture that
 * runs after inspection. Six matches Chromium's HTTP/1.1 limit per host.
 */
const RENDERED_REQUESTS_PER_ORIGIN = 6;
export type SourceCapability = (typeof SOURCE_CAPABILITIES)[number];
/** One host-injected surface to attribute away from the source. */
export interface HostResidue { host: string; selector: string; shadowSelector?: string; evidence: string }
export interface CapabilityRule {
  capability: SourceCapability;
  selector: string;
  evidence: string;
}
/** A surface attributed to the deployment host rather than to the source. */
export interface ExcludedSurface {
  host: string;
  selector: string;
  evidence: string;
  matched: number;
  elements: number;
}

export interface RenderedInspection {
  url: string;
  elements: number;
  textCharacters: number;
  counts: Record<'forms' | 'links' | 'images' | 'videos' | 'frames' | 'dialogs', number>;
  /**
   * Each finding carries the route it was observed on (this sample's `url`),
   * the selector that matched it, and bounded locators for the matches, so a
   * consumer can act on an occurrence instead of only on a site-wide band.
   */
  capabilities: Array<{ capability: SourceCapability; count: number; evidence: string; selector: string; locators: string[] }>;
  /** Host-injected surfaces, reported rather than silently dropped. */
  excluded: ExcludedSurface[];
  navigation: string[];
  /**
   * Same-origin links on this page that name media rather than a document.
   * They are left out of `navigation` and counted here, so the exclusion is
   * auditable rather than invisible.
   */
  mediaLinks: number;
  /**
   * External origins named in this page's script code, which does NOT mean they
   * receive form data. Its limits never affect `limited`, `unknowns` or complexity.
   */
  scriptDestinations: ScriptDestinations;
  requests: number;
  bytes: number;
  limited: boolean;
  unknowns: string[];
}

const GENERIC_RULES: CapabilityRule[] = [
  { capability: 'forms', selector: 'form', evidence: 'Rendered form; submission was not exercised' },
  { capability: 'navigation', selector: 'nav,[role="navigation"]', evidence: 'Rendered navigation landmark' },
  { capability: 'media', selector: 'video,audio,canvas', evidence: 'Media or canvas surface requires behavioral review' },
  { capability: 'embeds', selector: 'iframe,object,embed', evidence: 'Embedded surface; inner application behavior is unknown' },
  { capability: 'dialogs', selector: 'dialog,[role="dialog"],[aria-haspopup],[aria-expanded],details', evidence: 'Interactive disclosure or popup affordance' },
  // A "Log in" link usually leads to a separate app; only a password field on the site itself counts.
  { capability: 'membership', selector: PASSWORD_FIELD, evidence: 'Password field; authentication backend is unknown' },
  { capability: 'commerce', selector: '[itemtype*="schema.org/Product"],a[href*="/checkout"],form[action*="/cart"]', evidence: 'Product or checkout surface; transactions were not exercised' },
];

/** Runs at most `limit` requests per origin at once; later ones wait in order. */
function perOriginLimiter(limit: number) {
  const origins = new Map<string, { active: number; waiting: Array<() => void> }>();
  return async <T>(url: string, task: () => Promise<T>): Promise<T> => {
    const origin = new URL(url).origin;
    let slot = origins.get(origin);
    if (!slot) origins.set(origin, (slot = { active: 0, waiting: [] }));
    if (slot.active < limit) slot.active++;
    else await new Promise<void>((resolve) => slot!.waiting.push(resolve));
    const release = () => {
      // A finished request hands its place to the next waiter, if there is one.
      const next = slot!.waiting.shift();
      if (next) next();
      else if (--slot!.active === 0) origins.delete(origin);
    };
    try {
      return await task();
    } finally {
      // Node's fetch returns a finished connection to its pool on a later
      // turn. Handing the place over at once makes the next request open a
      // new connection, so connections would grow to twice the limit.
      setImmediate(release);
    }
  };
}

/**
 * Executable inline scripts of the document as served, so a script that removes
 * itself is still read. Host surfaces are left out where markup alone can
 * identify them; a `shadowSelector` rule needs the rendered DOM.
 */
function servedInlineScripts(html: string, residue: HostResidue[]): string[] {
  const $ = cheerio.load(html);
  // Template content is inert, except in a declarative shadow root.
  $('template:not([shadowrootmode])').remove();
  for (const rule of residue) {
    if (rule.shadowSelector) continue;
    try { $(rule.selector).remove(); } catch { /* a selector only the browser supports */ }
  }
  return $(INLINE_SCRIPT_SELECTOR).toArray().map((element) => $(element).text());
}

/** A bounded browser reader. Every network response is fetched through the same
 * size/redirect guard as HTTP inspection, including script-initiated requests.
 * POSTs and service workers are blocked; inspection never activates controls. */
export async function createRenderedInspector(signal: AbortSignal, requestTimeoutMs: number) {
  signal.throwIfAborted();
  const withOriginSlot = perOriginLimiter(RENDERED_REQUESTS_PER_ORIGIN);
  let browser: Browser | undefined;
  const close = async () => { await browser?.close(); };
  const abort = () => { void close().catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    browser = await launchChromium({ timeout: Math.min(requestTimeoutMs, 10_000) });
    signal.throwIfAborted();
  } catch (error) {
    signal.removeEventListener('abort', abort);
    await close();
    throw error;
  }
  return {
    async inspect(url: string, rules: CapabilityRule[] = [], residue: HostResidue[] = []): Promise<RenderedInspection> {
      signal.throwIfAborted();
      assertPublicHttpUrl(url);
      const context = await createSourceContext(browser!, {
        ...(await desktopContextOptions(browser!)),
        viewport: { width: 1440, height: 900 },
      });
      const page: Page = await context.newPage();
      let requests = 0;
      let bytes = 0;
      let limited = false;
      const unknowns = new Set<string>();
      let servedHtml = '';
      const fetchedScripts: string[] = [];
      const sampleSignal = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
      const abortSample = () => { void context.close().catch(() => undefined); };
      sampleSignal.addEventListener('abort', abortSample, { once: true });
      try {
        await context.route('**/*', async (route) => {
          const request = route.request();
          try {
            if (request.method() !== 'GET') throw new Error('Non-GET requests were blocked');
            if (++requests > 100 || bytes >= 10 * 1024 * 1024) {
              limited = true;
              throw new Error('Rendered resource budget reached');
            }
            const response = await withOriginSlot(request.url(), () => safeFetch(request.url(), {
              timeoutMs: requestTimeoutMs,
              maxBytes: Math.min(
                request.isNavigationRequest() ? INSPECT_DOCUMENT_MAX_BYTES : INSPECT_ASSET_MAX_BYTES,
                10 * 1024 * 1024 - bytes
              ),
              signal: sampleSignal,
              // Every request this page makes is actually fetched here, not by
              // the browser — so a source gated behind an entry-URL session
              // needs its cookie forwarded per request, scoped to that
              // request's own origin so it can't follow a cross-origin redirect.
              headersForOrigin: async (origin) => {
                const cookie = await sourceSessionCookieHeader(origin);
                return cookie ? { cookie } : undefined;
              },
            }));
            bytes += response.body.length;
            if (bytes > 10 * 1024 * 1024) { limited = true; throw new Error('Rendered byte budget reached'); }
            // Redirects are resolved by safeFetch; document origin must remain the
            // inspected origin, rather than executing a different origin in it.
            if (request.isNavigationRequest() && response.finalUrl !== request.url()) {
              throw new Error('Rendered navigation redirect requires separate inspection');
            }
            if (request.isNavigationRequest() && request.frame() === page.mainFrame()) servedHtml = response.body.toString('utf8');
            if (request.resourceType() === 'script' && response.status >= 200 && response.status < 300) fetchedScripts.push(response.body.toString('utf8'));
            const headers = Object.fromEntries(response.headers);
            delete headers['content-encoding'];
            delete headers['content-length'];
            await route.fulfill({ status: response.status, headers, body: response.body });
          } catch (error) {
            if (unknowns.size < 12) unknowns.add(error instanceof Error ? error.message.slice(0, 200) : 'Resource unavailable');
            await route.abort().catch(() => undefined);
          }
        });
        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: requestTimeoutMs });
        if (!response?.ok()) throw new Error(`Rendered entry returned HTTP ${response?.status() ?? 'unknown'}`);
        await page.waitForTimeout(300);
        const observed = await page.evaluate(({ rules, residue, linkLimit, scriptSelector, scriptLimit }) => {
          // Surfaces the deployment host injected are facts about the host.
          // They are subtracted from what the source is said to contain, and
          // reported, so an exclusion is auditable rather than invisible.
          const injected = new Set<Element>();
          const excluded = residue.map((rule) => {
            const roots = [...document.querySelectorAll(rule.selector)].filter((root) => {
              if (!rule.shadowSelector) return true;
              try { return Boolean(root.shadowRoot?.querySelector(rule.shadowSelector)); } catch { return false; }
            });
            for (const root of roots) {
              injected.add(root);
              for (const node of root.querySelectorAll('*')) injected.add(node);
            }
            return { host: rule.host, selector: rule.selector, evidence: rule.evidence, matched: roots.length, elements: roots.reduce((total, root) => total + 1 + root.querySelectorAll('*').length, 0) };
          });
          const authored = [...document.querySelectorAll('*')].filter((element) => !injected.has(element));
          const counts = {
            forms: authored.filter((element) => element.matches('form')).length,
            links: authored.filter((element) => element.matches('a[href]')).length,
            images: authored.filter((element) => element.matches('img')).length,
            videos: authored.filter((element) => element.matches('video,audio,canvas')).length,
            frames: authored.filter((element) => element.matches('iframe,object,embed')).length,
            dialogs: authored.filter((element) => element.matches('dialog,[role="dialog"],[aria-haspopup],[aria-expanded],details')).length,
          };
          const capabilities = rules.flatMap((rule) => {
            const matches = authored.filter((element) => element.matches(rule.selector));
            const locators = matches.slice(0, 5).map((element) => {
              const id = element.id ? `#${element.id}` : '';
              const classes = (element.getAttribute('class') ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 3).map((name) => `.${name}`).join('');
              return `${element.tagName.toLowerCase()}${id}${classes}`.slice(0, 120);
            });
            return matches.length ? [{ capability: rule.capability, count: matches.length, evidence: rule.evidence, selector: rule.selector, locators }] : [];
          });
          // Same-origin links leave the page on a wide bound, so the media
          // predicate is applied once, in Node, before the navigation cap below.
          const links = [...new Set(authored.filter((element) => element.matches('a[href]'))
            .map((a) => (a as HTMLAnchorElement).href).filter((href) => {
              try { return new URL(href).origin === location.origin; } catch { return false; }
            }))];
          // Reading stops once the scan limit is passed, which marks the result truncated.
          const inlineScripts: Array<{ text: string; injected: boolean }> = [];
          let scriptCharacters = 0;
          for (const script of document.querySelectorAll(scriptSelector)) {
            if (scriptCharacters > scriptLimit) break;
            const text = script.textContent ?? '';
            scriptCharacters += text.length;
            inlineScripts.push({ text: text.slice(0, scriptLimit + 1), injected: injected.has(script) });
          }
          return { url: location.href, elements: authored.length,
            textCharacters: (document.body?.innerText ?? '').trim().length, counts, capabilities,
            excluded: excluded.filter((rule) => rule.matched > 0),
            links: links.slice(0, linkLimit), linksLimited: links.length > linkLimit,
            inlineScripts, scriptsLimited: scriptCharacters > scriptLimit };
        }, { rules: [...GENERIC_RULES, ...rules].slice(0, 64), residue: residue.slice(0, 64), linkLimit: LINK_LIMIT,
          scriptSelector: INLINE_SCRIPT_SELECTOR, scriptLimit: SCRIPT_SCAN_MAX_BYTES });
        sampleSignal.throwIfAborted();
        // Media is filtered before the navigation cap, not after. A gallery links
        // straight to its own files, and those links would otherwise spend the
        // whole budget and leave the real menu undiscovered.
        const { links, linksLimited, inlineScripts, scriptsLimited, ...facts } = observed;
        const documents = links.filter((href) => !isNonDocumentUrl(href));
        const navigationLimited = linksLimited || documents.length > NAVIGATION_LIMIT;
        if (linksLimited) unknowns.add(`Rendered link inventory reached ${LINK_LIMIT} same-origin links`);
        if (documents.length > NAVIGATION_LIMIT) unknowns.add(`Rendered navigation inventory reached ${NAVIGATION_LIMIT} links`);
        const hostScripts = new Set(inlineScripts.filter((script) => script.injected).map((script) => script.text));
        // A set, so a script present both as served and as rendered is scanned once.
        const scripts = new Set([
          ...inlineScripts.filter((script) => !script.injected).map((script) => script.text),
          ...servedInlineScripts(servedHtml, residue.slice(0, 64)).filter((text) => !hostScripts.has(text)),
          ...fetchedScripts,
        ]);
        const destinations = scriptDestinations(scripts, new URL(url).origin);
        return { ...facts, navigation: documents.slice(0, NAVIGATION_LIMIT), mediaLinks: links.length - documents.length,
          scriptDestinations: { ...destinations, truncated: destinations.truncated || scriptsLimited },
          requests, bytes, limited: limited || navigationLimited, unknowns: [...unknowns] };
      } finally {
        sampleSignal.removeEventListener('abort', abortSample);
        await context.close();
      }
    },
    async close() { signal.removeEventListener('abort', abort); await close(); },
  };
}

export interface SourceComplexity {
  band: 'simple' | 'moderate' | 'complex' | 'unknown';
  observedBand: 'simple' | 'moderate' | 'complex' | 'unknown';
  confidence: 'bounded-sample' | 'incomplete';
  factors: Array<{ code: string; value: number; reason: string }>;
}

/** What bounded discovery measured about the route inventory, passed in by the caller rather than recomputed. */
export interface SourceComplexityDiscovery {
  /** Distinct routes the bounded discovery inventory ended with (`coverage.discovery.routes`). */
  routes: number;
  /** True when discovery reached its route limit: the site has at least that many pages. */
  truncated: boolean;
}

// Complexity band thresholds. Provisional pending move-history data: no
// calibrated move outcomes exist yet, so they explain a band, not predict one.
/** More than this many rendered DOM elements on one sampled route makes the observed band complex. */
export const COMPLEX_ELEMENTS = 2_000;
/** More than this many rendered DOM elements on one sampled route makes the observed band at least moderate. */
export const MODERATE_ELEMENTS = 500;
/** More than this many images on one sampled route makes the observed band at least moderate. */
export const MODERATE_IMAGES = 150;
/** More than this many discovered routes, or discovery stopping at its limit, makes the observed band at least moderate. */
export const MODERATE_PAGES = 50;

/**
 * `band` and `confidence` answer different questions, so they take different
 * conditions.
 *
 * `band` is `unknown` for "missing rendered samples, truncated
 * discovery/sampling, or limited/blocked resources" -- a site-wide
 * classification is not offered from a partial view of the site.
 *
 * `confidence: bounded-sample` means "the declared sample completed", and
 * unsampled routes are listed alongside responsive behavior and backend
 * functionality as things that remain explicitly unknown. Sampling fewer routes
 * than were discovered is the bound working as declared, not the sample failing,
 * so it does not lower confidence. Both quotes are from docs/inspection.md.
 *
 * `discovery` carries what the bounded route inventory measured (`coverage.discovery`)
 * so page count can raise the band without this function recomputing discovery.
 * Discovery that stopped at its limit means the site has at least that many
 * pages, so it raises `observedBand` to `moderate`; `band` still withholds to
 * `unknown` through `incomplete`, which the caller keeps true in that case.
 */
export function sourceComplexity(samples: RenderedInspection[], incomplete: boolean, sampleIncomplete: boolean, discovery: SourceComplexityDiscovery): SourceComplexity {
  const factors: SourceComplexity['factors'] = [];
  const maxElements = Math.max(0, ...samples.map((sample) => sample.elements));
  const maxImages = Math.max(0, ...samples.map((sample) => sample.counts.images));
  const capabilityCounts = new Map<SourceCapability, number>();
  for (const sample of samples) for (const finding of sample.capabilities) {
    capabilityCounts.set(finding.capability, Math.max(capabilityCounts.get(finding.capability) ?? 0, finding.count));
  }
  for (const [code, value] of capabilityCounts) {
    if (code !== 'navigation') factors.push({ code, value, reason: `Maximum observed ${code} matches on one sampled route` });
  }
  factors.push({ code: 'elements', value: maxElements, reason: 'Maximum rendered DOM element count on a sampled route' });
  factors.push({ code: 'images', value: maxImages, reason: 'Maximum rendered image count on a sampled route' });
  factors.push({ code: 'pages', value: discovery.routes, reason: 'Discovered route count in the bounded inventory' });
  // Booking, commerce, events and membership name backend-backed app surfaces:
  // they need a destination that can materialize working backend functionality.
  const app = ['booking', 'commerce', 'events', 'membership'].some((key) => capabilityCounts.has(key as SourceCapability));
  const surface = [...capabilityCounts.keys()].some((code) => code !== 'navigation');
  const observedBand = !samples.length ? 'unknown' : app || maxElements > COMPLEX_ELEMENTS ? 'complex'
    : surface || maxImages > MODERATE_IMAGES || discovery.truncated || discovery.routes > MODERATE_PAGES || maxElements > MODERATE_ELEMENTS ? 'moderate' : 'simple';
  const unmeasured = samples.some((sample) => sample.limited || sample.unknowns.length > 0);
  const uncertain = incomplete || unmeasured;
  const sampleUncertain = sampleIncomplete || unmeasured;
  return { band: uncertain ? 'unknown' : observedBand, observedBand,
    confidence: sampleUncertain ? 'incomplete' : 'bounded-sample', factors };
}
