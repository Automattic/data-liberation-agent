import * as cheerio from 'cheerio';
import { ensurePageHelpers } from './browser-kit/page-helpers.js';
import type { Browser, Page } from 'playwright';
import { documentRequestUrl } from './url/route-key.js';
import { detectHosts, hostResidue } from '../platform/host.js';
import { CLEANUP_SCHEMA } from './diagnostics/schemas.js';

export const CLEANUP_CATEGORIES = ['advertisement', 'source-attribution', 'provider-service', 'tracking'] as const;
export type CleanupCategory = typeof CLEANUP_CATEGORIES[number];
export interface CleanupRule {
  id: string;
  /** `provider-service`: provider runtime UI that only works on the provider
   *  (a site-members login), so a copy can only ship it broken. */
  category: CleanupCategory;
  selector: string;
  /** The match counts only when its open shadow root contains this selector. */
  shadowSelector?: string;
  /** Detected deployment host and its residue attribution. */
  host?: string;
  evidence?: string;
  /** Credit links remove their attribution phrase, retaining owner footer text. */
  credit?: boolean;
  /** Generic acquisition bars require explicit promotion language. */
  promotion?: boolean;
  /** Unnamed builder chrome requires an authoring affordance plus its vendor's assets. */
  builderChrome?: boolean;
  /** Browser-measured invisible/tiny images without authored link or alt content. */
  trackingImage?: boolean;
  /** Browser-measured rendered frames of at most 1×1 px loading a network source. */
  trackingFrame?: boolean;
  /** Adapter-owned brand spelling for plain-text footer credit removal. */
  creditText?: string;
  /** Custom properties this chrome publishes its own height into, so the space
   *  it reserved is reclaimed with it rather than frozen at the captured value. */
  reclaimVariables?: string[];
  hosts?: string[];
  /** Match the referenced URL's pathname, in addition to any host restriction. */
  pathPrefixes?: string[];
  /** The provider may withhold this route's content behind this element (a
   *  members-only page). Its removal marks the route as gated only when the
   *  page kept no content root; the same element can also wrap a login opened
   *  over a public page. See `access-gate.ts`. Names the provider for the
   *  owner-facing note. */
  accessGate?: { provider: string };
}
export interface CleanupPolicy {
  schema: typeof CLEANUP_SCHEMA;
  rules: CleanupRule[];
  promotion: { text: string; signup: string };
  builderChrome: { affordance: string };
}

const PROMOTION_PATTERNS = {
  text: '\\bpowered by\\b|\\bcreate your own (?:unique )?website\\b',
  signup: '\\b(?:sign[ -]?up|get started|start (?:your|a) (?:site|website))\\b',
};

/** An offer to open this page in the tool that produced it, addressed to whoever
 * is looking at it — the shape every builder badge shares regardless of vendor.
 * Allow a bounded object phrase, as in "built my app for free using". */
const BUILDER_CHROME_PATTERNS = {
  affordance: '\\b(?:edit|made|built|created|designed|generated)\\s+(?:\\w+\\s+){0,4}?(?:with|on|by|using)\\b|\\bcreate\\s+(?:a|an|your(?:\\s+own)?)\\s+(?:unique\\s+)?(?:site|website|app)\\b|\\bfree\\s+trial\\b',
};

/** Shared recognition for live cleanup, overlay classification and old exports. */
export function isSourcePromotion(text: string): boolean {
  return new RegExp(PROMOTION_PATTERNS.text, 'i').test(text) && new RegExp(PROMOTION_PATTERNS.signup, 'i').test(text);
}
export interface CleanupRecord {
  rule: string;
  category: CleanupRule['category'];
  selector: string;
  text: string;
  host?: string;
  evidence?: string;
  action: 'remove' | 'remove-credit-text';
  reclaimedBodyPadding: boolean;
  /** Custom properties zeroed because this removal took the space they reserved. */
  reclaimedVariables?: string[];
}
export interface CleanupReport {
  url: string;
  viewport: number;
  removed: number;
  records: CleanupRecord[];
  truncated: boolean;
  failures: string[];
  residual: number;
  unknowns?: string[];
  /** Orphaned `#id` style rules removed from inline styles after element removal. */
  strippedCssRules?: number;
  /** Installed over a document whose earlier cleanup state was lost to a
   *  source-side re-initialization, so the evidence names the report actually
   *  behind the captured artifacts rather than an unbroken lifecycle. */
  recovered?: boolean;
}

const AD_RULES: CleanupRule[] = [
  { id: 'ad-slots', category: 'advertisement', selector: '.adsbygoogle,[data-ad-slot],[data-ad-unit],[data-ad-client],[data-google-query-id],[id^="div-gpt-ad"],.ad-slot,.ad-container,.advertisement,.OUTBRAIN,.trc_rbox_container,[aria-label="Advertisement" i],[aria-label="Advertisements" i]' },
  { id: 'ad-frames', category: 'advertisement', selector: 'iframe[id^="google_ads_iframe"],iframe[id^="aswift_"]' },
  { id: 'ad-network', category: 'advertisement', selector: 'iframe[src],script[src]', hosts: ['googlesyndication.com', 'doubleclick.net', 'ads.yahoo.com', 'adnxs.com'] },
  { id: 'provider-acquisition', category: 'source-attribution', selector: 'body > div,body > aside,footer > div', promotion: true },
];

/** Captcha providers render a status widget into the page's own forms at
 *  runtime: an icon, status text and hidden solution inputs. Serialized, it is
 *  dead markup sitting beside the submit control, and downstream form importers
 *  decline the whole form over the extra item. The verification only ever worked
 *  on the provider, so the widget root goes wherever a form embeds it;
 *  surrounding fields and the submit control stay. One.com wraps the Friendly
 *  Captcha widget in its own container (`#frcFieldContainer`) instead of
 *  emitting the provider's own root class, so that wrapper is in the same
 *  selector list. */
const CAPTCHA_WIDGET_RULE: CleanupRule = {
  id: 'captcha-widget', category: 'provider-service',
  selector: '.frc-captcha,#frcFieldContainer,.g-recaptcha,.grecaptcha-badge,.h-captcha,.cf-turnstile',
};

/** Last rule in the policy: a platform that names its own badge keeps the
 * attribution in the evidence, and this catches the platforms nobody named.
 * A link stands for the fixed box around it, wherever an app tree nests that. */
const BUILDER_CHROME_RULE: CleanupRule = {
  id: 'builder-chrome', category: 'source-attribution', builderChrome: true,
  selector: 'body > div,body > aside,body > a,body > span,footer > div,a[href]',
};

const TRACKING_IMAGE_RULE: CleanupRule = {
  id: 'tracking-image', category: 'tracking', selector: 'img', trackingImage: true,
  evidence: 'Loaded image of at most 8×8 px, rendered at most 1×1 px or not rendered, outside a link, without alt or a lazy-load source',
};

/** Third-party SDKs (a consent manager's offscreen frame) inject a rendered
 *  1×1 frame. Cleanup removes their loader script, so the frame is all that
 *  is left of them. Frames that are not rendered (a hidden tab) keep their
 *  content, and frames of real size are embeds. */
const TRACKING_FRAME_RULE: CleanupRule = {
  id: 'tracking-frame', category: 'tracking', selector: 'iframe[src]', trackingFrame: true,
  evidence: 'Rendered frame loading a network source, at most 1×1 px',
};

export function cleanupPolicy(rules: CleanupRule[] = []): CleanupPolicy {
  return { schema: CLEANUP_SCHEMA, rules: [...AD_RULES, CAPTCHA_WIDGET_RULE, TRACKING_IMAGE_RULE, TRACKING_FRAME_RULE, ...rules, BUILDER_CHROME_RULE],
    promotion: { ...PROMOTION_PATTERNS }, builderChrome: { ...BUILDER_CHROME_PATTERNS } };
}

const UNCONDITIONAL_RULE_KEYS = new Set(['id', 'category', 'selector', 'evidence', 'reclaimVariables', 'accessGate']);

/**
 * Drop from server HTML what cleanup removes from every captured document by
 * selector alone, so the two can be compared element for element. Rules that
 * also need a host, text, layout or shadow root are left to the page.
 */
export function withoutCleanedElements(html: string, policy: CleanupPolicy): string {
  const $ = cheerio.load(html);
  let removed = 0;
  for (const rule of policy.rules) {
    if (!Object.entries(rule).every(([key, value]) => value === undefined || UNCONDITIONAL_RULE_KEYS.has(key))) continue;
    removed += $(rule.selector).remove().length;
  }
  return removed ? $.html() : html;
}

/** Only the hosts serving this document contribute attribution cleanup. */
export function cleanupPolicyForResponse(policy: CleanupPolicy, response: { headers?: () => unknown } | null | undefined, html: string): CleanupPolicy {
  let headers = new Headers();
  try {
    headers = new Headers(response?.headers?.() as HeadersInit | undefined);
  } catch {
    // Unavailable or malformed response headers are not host evidence.
  }
  const rules: CleanupRule[] = hostResidue(detectHosts(headers, html)).map((rule, index) => ({
    ...rule, id: `host-${rule.host}-${index}`, category: 'source-attribution',
  }));
  return { ...policy, rules: [...rules, ...policy.rules] };
}

/** Source adapters supply identity; the matching/removal mechanism is shared. */
export function providerCreditRules(id: string, hosts: string[], brand: string): CleanupRule[] {
  return [
    { id: `${id}-credit`, category: 'source-attribution', selector: 'a[href]', hosts, credit: true },
    { id: `${id}-credit-text`, category: 'source-attribution', selector: 'footer,[role="contentinfo"],body', creditText: brand },
  ];
}

export function validateCleanupPolicy(value: unknown): asserts value is CleanupPolicy {
  const policy = value as CleanupPolicy;
  if (!policy || policy.schema !== CLEANUP_SCHEMA || policy.promotion?.text !== PROMOTION_PATTERNS.text ||
    policy.promotion?.signup !== PROMOTION_PATTERNS.signup ||
    policy.builderChrome?.affordance !== BUILDER_CHROME_PATTERNS.affordance ||
    !Array.isArray(policy.rules) || policy.rules.length > 100 ||
    policy.rules.some((rule) => !rule || typeof rule.id !== 'string' || typeof rule.selector !== 'string' ||
      rule.selector.length > 2000 || (rule.shadowSelector !== undefined && (typeof rule.shadowSelector !== 'string' || rule.shadowSelector.length > 2000)) || !(CLEANUP_CATEGORIES as readonly string[]).includes(rule.category) ||
      (rule.accessGate !== undefined && (typeof rule.accessGate?.provider !== 'string' || !rule.accessGate.provider || rule.accessGate.provider.length > 100)) ||
      (rule.creditText !== undefined && (typeof rule.creditText !== 'string' || rule.creditText.length > 100)) ||
      (rule.reclaimVariables !== undefined && (!Array.isArray(rule.reclaimVariables) || rule.reclaimVariables.length > 20 ||
        rule.reclaimVariables.some((name) => typeof name !== 'string' || !/^--[\w-]{1,100}$/.test(name)))) ||
      (rule.pathPrefixes !== undefined && (!Array.isArray(rule.pathPrefixes) || rule.pathPrefixes.some((prefix) => typeof prefix !== 'string' || !prefix.startsWith('/')))) ||
      (rule.hosts !== undefined && (!Array.isArray(rule.hosts) || rule.hosts.some((host) => typeof host !== 'string'))))) {
    throw new Error('Unsupported or invalid source cleanup policy; recapture with a supported policy');
  }
}

/** This function is serialized into the page. All policy and mechanics live
 *  here so live capture and comparison use identical removal/reflow behavior. */
export function installCleanupInPage(args: { policy: CleanupPolicy; recovered?: boolean }): CleanupReport {
  const { policy, recovered } = args;
  // Polyfill tsx/esbuild's __name helper inside the page (mirrors screenshotter)
  // — page.evaluate closures serialized under tsx carry __name() instrumentation
  // that the built bundle does not emit.
  const globalWithName = globalThis as typeof globalThis & {
    __name?: ( fn: unknown ) => unknown;
  };
  if ( typeof globalWithName.__name === 'undefined' ) {
    globalWithName.__name = ( fn ) => fn;
  }
  type State = { report: CleanupReport; observer: MutationObserver; sweep: () => void };
  const host = window as unknown as { __dlaCleanup?: State };
  host.__dlaCleanup?.observer.disconnect();
  const report: CleanupReport = { url: location.href, viewport: innerWidth, removed: 0, records: [], truncated: false, failures: [], residual: 0 };
  // Removing an element orphans the CSS rules that only existed to style it.
  // Attribution chrome routinely ships a stylesheet beside its markup; if those
  // rules survive they are captured into website/ and re-projected into the
  // destination theme. Track every id that left the DOM (removed nodes and
  // their subtrees) and strip `#id` rules from inline styles.
  const orphanedIds = new Set<string>();
  const dropped = { count: 0 };
  const orphanIdsIn = (node: Element) => {
    if (node.id) orphanedIds.add(node.id);
    for (const owned of node.querySelectorAll('[id]')) orphanedIds.add(owned.id);
  };
  let idPattern: RegExp | null = null;
  let idPatternSize = -1;
  /** Text-level scan so owner rules keep their exact bytes; only preludes
   * naming an orphaned id are dropped. Attribute selectors are masked first so
   * `[href="#id"]` (a rule about a linking element, not the removed one) is kept. */
  const stripOrphanedCss = () => {
    if (!orphanedIds.size) return;
    if (!idPattern || orphanedIds.size !== idPatternSize) {
      idPattern = new RegExp([...orphanedIds].map((id) => `#${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).join('|'));
      idPatternSize = orphanedIds.size;
    }
    const grouping = /^@(?:media|supports|layer|container|scope|document)\b/i;
    const scan = (css: string): string => {
      let out = '';
      let index = 0;
      while (index < css.length) {
        let prelude = '';
        while (index < css.length) {
          const ch = css[index];
          if (ch === '"' || ch === "'") { const stop = css.indexOf(ch, index + 1); const end = stop === -1 ? css.length : stop + 1; prelude += css.slice(index, end); index = end; continue; }
          if (ch === '/' && css[index + 1] === '*') { const stop = css.indexOf('*/', index + 2); const end = stop === -1 ? css.length : stop + 2; prelude += css.slice(index, end); index = end; continue; }
          if (ch === '{' || ch === ';' || ch === '}') break;
          prelude += ch;
          index++;
        }
        if (index >= css.length) { out += prelude; break; }
        if (css[index] !== '{') { out += prelude + css[index]; index++; continue; }
        let depth = 0;
        let close = index;
        while (close < css.length) {
          const ch = css[close];
          if (ch === '"' || ch === "'") { const stop = css.indexOf(ch, close + 1); close = stop === -1 ? css.length : stop + 1; continue; }
          if (ch === '/' && css[close + 1] === '*') { const stop = css.indexOf('*/', close + 2); close = stop === -1 ? css.length : stop + 2; continue; }
          if (ch === '{') depth++;
          else if (ch === '}') { depth--; if (!depth) { close++; break; } }
          close++;
        }
        const selector = prelude.trim();
        const body = depth === 0 ? css.slice(index + 1, close - 1) : css.slice(index + 1, close);
        if (selector.startsWith('@')) {
          if (grouping.test(selector)) {
            const inner = scan(body);
            if (inner.trim()) out += `${prelude}{${inner}}`;
          } else out += prelude + css.slice(index, close);
        } else if (idPattern!.test(selector.replace(/\[[^\]]*\]/g, ''))) dropped.count++;
        else if (body.includes('{')) out += `${prelude}{${scan(body)}}`;
        else out += prelude + css.slice(index, close);
        index = close;
      }
      return out;
    };
    let pass = 0;
    for (const style of document.querySelectorAll('style')) {
      const css = style.textContent ?? '';
      let relevant = false;
      for (const id of orphanedIds) if (css.includes(`#${id}`)) { relevant = true; break; }
      if (!relevant) continue;
      const before = dropped.count;
      const cleaned = scan(css);
      pass += dropped.count - before;
      if (cleaned !== css) style.textContent = cleaned;
    }
    if (pass) report.strippedCssRules = (report.strippedCssRules ?? 0) + pass;
  };
  // Chrome that reserves its own space does not always do it with padding on
  // the body. A provider runtime that measures its bar and publishes the height
  // as a custom property leaves that reservation behind when the bar is removed,
  // frozen at whatever the live session measured, and every rule reading the
  // property keeps holding space for something that is gone. Zero it at the root
  // in a stylesheet, so the reclaimed value travels with the serialized document
  // instead of living only in this session.
  const reclaimedSpace = new Set<string>();
  let reclaimedSheet: HTMLStyleElement | null = null;
  const reclaimReservedSpace = (rule: CleanupRule): string[] | undefined => {
    const reclaimed: string[] = [];
    for (const name of rule.reclaimVariables ?? []) {
      if (reclaimedSpace.has(name)) continue;
      // An undeclared property reserves nothing here, and declaring it would
      // instead override the `var(--name, fallback)` its readers rely on.
      const declared = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      if (!declared || parseFloat(declared) === 0) continue;
      reclaimedSpace.add(name);
      reclaimed.push(name);
    }
    if (!reclaimed.length) return undefined;
    if (!reclaimedSheet) {
      reclaimedSheet = document.createElement('style');
      reclaimedSheet.setAttribute('data-blocks-engine-capture-reclaimed-space', '');
      (document.head ?? document.documentElement).append(reclaimedSheet);
    }
    reclaimedSheet.textContent = `:root{${[...reclaimedSpace].map((name) => `${name}:0px!important`).join(';')}}`;
    return reclaimed;
  };
  // Providers qualify the verb ("Powered and secured by Wix"), so one optional
  // conjoined word is part of the phrase everywhere it is matched.
  const powered = 'powered(?:\\s+and\\s+\\w+)?\\s+by';
  // "Published with" is Ghost's own credit phrasing (aftermath.site, older Casper).
  const creditPhrase = new RegExp(`(?:${powered}|built (?:with|on|by)|created (?:with|using)|published with|website (?:by|built with)|proudly created with)\\s*`, 'i');
  const ownerContent = /©|copyright|all rights reserved/i;
  const promotionText = new RegExp(policy.promotion.text, 'i');
  const promotionSignup = new RegExp(policy.promotion.signup, 'i');
  const builderAffordance = new RegExp(policy.builderChrome.affordance, 'i');
  // Words that describe the offer rather than name who is making it. A token
  // left after this is a candidate brand, and a brand is what owns a domain.
  const genericWords = new Set(['edit', 'made', 'built', 'created', 'designed', 'generated', 'with', 'using',
    'the', 'this', 'your', 'our', 'site', 'sites', 'website', 'page', 'badge', 'close', 'open', 'love',
    'app', 'apps', 'www', 'cdn', 'static', 'media', 'assets', 'images', 'files', 'com', 'net', 'org', 'dev']);
  /**
   * Host-platform builder chrome: a viewport-anchored badge offering to open
   * this page in the tool that produced it. Recognised structurally rather than
   * by brand, so an unknown builder is handled the same as a named one:
   *
   *  - fixed to the viewport, so it is chrome layered over the document rather
   *    than a part of it that the owner placed in the flow;
   *  - its accessible text is short enough to be a badge and makes an authoring
   *    offer naming an entity (wordmarks ship as images, so alt/aria count);
   *  - and that same entity serves an asset or link inside the badge from its
   *    own domain.
   *
   * The last condition is what keeps authored content safe. "Made with love in
   * Brooklyn" names nobody who owns a domain, and an owner's own floating CTA
   * does not load a stranger's wordmark to make its point.
   */
  const builderChrome = (node: Element): boolean => {
    const style = getComputedStyle(node);
    if (style.position !== 'fixed' || style.visibility === 'hidden') return false;
    const rect = node.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    const label = [node.textContent ?? '', node.getAttribute('aria-label') ?? '', node.getAttribute('title') ?? '',
      ...[...node.querySelectorAll('img,[aria-label],[title]')].flatMap((child) =>
        ['alt', 'aria-label', 'title'].map((name) => child.getAttribute(name) ?? ''))]
      .join(' ').replace(/\s+/g, ' ').trim();
    if (label.length > 200 || !builderAffordance.test(label)) return false;
    const brands = [...new Set(label.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? [])].filter((word) => !genericWords.has(word));
    if (!brands.length) return false;
    const origin = location.hostname.toLowerCase();
    for (const source of [node, ...node.querySelectorAll('[href],[src]')]) {
      let host: string;
      try { host = new URL(source.getAttribute('href') ?? source.getAttribute('src') ?? '', location.href).hostname.toLowerCase(); }
      catch { continue; }
      // The owner's own infrastructure is not a third party advertising itself.
      if (!host || host === origin || host.endsWith(`.${origin}`) || origin.endsWith(`.${host}`)) continue;
      if (host.split(/[.-]/).some((part) => brands.includes(part))) return true;
    }
    return false;
  };
  /** The badge a match stands for: itself at the top level, or the fixed box around a link to another host. */
  const builderBadge = (match: Element): Element | null => {
    let node: Element | null = match;
    if (match instanceof HTMLAnchorElement && match.hostname !== location.hostname) {
      while (node && node !== document.body && getComputedStyle(node).position !== 'fixed') node = node.parentElement;
    }
    return node && node !== document.body && builderChrome(node) ? node : null;
  };
  const selectorFor = (node: Element) => window.__dlaPage.selectorPath(node, { index: 'child', id: 'ancestor', maxDepth: 6, maxIdLength: 120 });
  const eligible = (node: Element, rule: CleanupRule) => {
    if (rule.shadowSelector) {
      try { if (!node.shadowRoot?.querySelector(rule.shadowSelector)) return false; }
      catch { if (!report.failures.includes(rule.id)) report.failures.push(rule.id); return false; }
    }
    if (rule.trackingImage) {
      if (node.tagName !== 'IMG' || node.closest('a[href],[role="link"]') || node.getAttribute('alt')?.trim()) return false;
      // A tracking pixel is a loaded resource of a few pixels (Jetpack Stats
      // serves 6×5). Hidden slides, tabs and responsive images load real
      // dimensions; lazy placeholders name their source.
      const image = node as HTMLImageElement;
      // Inert local placeholders are not network beacons.
      if (/^(?:data|blob):/i.test(image.currentSrc || image.src)) return false;
      if (!image.complete || image.naturalWidth < 1 || image.naturalWidth > 8 || image.naturalHeight > 8) return false;
      if ([...image.getAttributeNames()].some(name => /^(?:srcset|data-(?:src|srcset|lazy.*|original))$/i.test(name))) return false;
      const rect = image.getBoundingClientRect();
      return (rect.width <= 1 && rect.height <= 1) || !image.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    if (rule.trackingFrame) {
      const frame = node as HTMLIFrameElement;
      if (node.tagName !== 'IFRAME' || !/^https?:$/i.test(new URL(frame.src || 'about:blank', location.href).protocol)) return false;
      // The content box: a frame's default border adds 4 px to its outer box.
      return frame.clientWidth <= 1 && frame.clientHeight <= 1 && frame.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
    }
    if (rule.hosts || rule.pathPrefixes) {
      let url: URL;
      try { url = new URL(node.getAttribute('href') ?? node.getAttribute('src') ?? '', location.href); }
      catch { return false; }
      if (rule.hosts && !rule.hosts.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) return false;
      if (rule.pathPrefixes && !rule.pathPrefixes.some((prefix) => url.pathname.startsWith(prefix))) return false;
    }
    if (rule.promotion) {
      const text = node.textContent ?? '';
      return getComputedStyle(node).position === 'fixed' && text.length < 600 &&
        promotionText.test(text) && promotionSignup.test(text);
    }
    if (rule.builderChrome) return builderBadge(node) !== null;
    if (rule.credit) {
      const text = node.parentElement?.textContent ?? node.textContent ?? '';
      if (node.closest('article,main') && !node.closest('footer,[role="contentinfo"]')) return false;
      return creditPhrase.test(text) && text.length < 1000;
    }
    return true;
  };
  // Where a rule removed a node in an earlier sweep (rule id + position path).
  // A later match at the same place is the source runtime re-rendering it.
  const HIDDEN_ATTRIBUTE = 'data-blocks-engine-capture-cleanup-hidden';
  const removedEarlier = new Set<string>();
  let removedThisSweep: string[] = [];
  const removeMatching = () => {
    for (const rule of policy.rules) {
      let matches: NodeListOf<Element>;
      try { matches = document.querySelectorAll(rule.selector); }
      catch { if (!report.failures.includes(rule.id)) report.failures.push(rule.id); continue; }
      for (const match of matches) {
        if (!match.isConnected || match.closest(`[${HIDDEN_ATTRIBUTE}]`) || !eligible(match, rule)) continue;
        if (report.removed >= 1000) { report.truncated = true; report.residual++; return; }
        if (rule.creditText) {
          const brand = rule.creditText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const expression = new RegExp(`(?:proudly\\s+)?(?:${powered}|made\\s+with|built (?:with|on|by)|created (?:with|using)|website by)\\s+${brand}(?:\\.com)?\\b[.!]?`, 'gi');
          const walker = document.createTreeWalker(match, NodeFilter.SHOW_TEXT);
          const nodes: Array<{ node: Node; start: number; text: string }> = [];
          let content = '';
          let text: Node | null;
          while ((text = walker.nextNode())) {
            if (text.parentElement?.closest('script,style,noscript')) continue;
            // Same boundary as the link credit rule: article/main prose is owner
            // content, even when it reads like a credit ("new sites are created
            // with Ghost's theme" on demo.ghost.io), unless it sits in a footer.
            if (text.parentElement?.closest('article,main') && !text.parentElement.closest('footer,[role="contentinfo"]')) continue;
            const value = text.textContent ?? '';
            nodes.push({ node: text, start: content.length, text: value });
            content += value;
          }
          // Credit phrases often span styled spans and an anchor. Remove only
          // their text ranges, preserving surrounding copyright and markup.
          for (const found of [...content.matchAll(expression)].reverse()) {
            if (report.removed >= 1000) { report.truncated = true; report.residual++; return; }
            const start = found.index;
            const end = start + found[0].length;
            for (const item of nodes) {
              const from = Math.max(0, start - item.start);
              const to = Math.min(item.text.length, end - item.start);
              if (from >= to) continue;
              const value = item.node.textContent ?? '';
              item.node.textContent = value.slice(0, from) + value.slice(to);
              const anchor = item.node.parentElement?.closest('a');
              if (anchor && !anchor.textContent?.trim() && !anchor.querySelector('img,svg')) { orphanIdsIn(anchor); anchor.remove(); }
            }
            report.removed++;
            if (report.records.length < 200) report.records.push({ rule: rule.id, category: rule.category, selector: selectorFor(match), text: found[0].slice(0, 160), action: 'remove-credit-text', reclaimedBodyPadding: false });
            else report.truncated = true;
          }
          continue;
        }
        let node = rule.builderChrome ? builderBadge(match) ?? match : match;
        if (rule.credit) {
          // Remove a dedicated credit line, but never the owner's whole footer.
          const parent = node.parentElement;
          if (parent && /^(P|SPAN|DIV)$/.test(parent.tagName) &&
            (parent.textContent?.length ?? 0) < 240 && creditPhrase.test(parent.textContent ?? '') &&
            !ownerContent.test(parent.textContent ?? '') && parent.querySelectorAll('a').length === 1 &&
            !parent.querySelector('img,video,form,input,button')) node = parent;
          else {
            const previous = node.previousSibling;
            if (previous?.nodeType === Node.TEXT_NODE) previous.textContent = (previous.textContent ?? '').replace(new RegExp(`(?:${powered}|built (?:with|on|by)|created (?:with|using)|published with|proudly created with)\\s*$`, 'i'), '');
          }
        }
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        let reclaimedBodyPadding = false;
        if (style.position === 'fixed') {
          for (const side of ['top', 'bottom'] as const) {
            const property = side === 'top' ? 'padding-top' : 'padding-bottom';
            if (parseFloat(style[side]) === 0 && rect.height > 0 &&
              Math.abs(parseFloat(getComputedStyle(document.body).getPropertyValue(property)) - rect.height) < 1) {
              document.body.style.setProperty(property, '0px', 'important');
              reclaimedBodyPadding = true;
            }
          }
        }
        const reclaimedVariables = reclaimReservedSpace(rule);
        // An access gate's removal is what turns the route into a placeholder
        // (see access-gate.ts), so its first record is kept past the cap: a busy
        // page must never strip the gate without the evidence that places the note.
        const firstGateRecord = Boolean(rule.accessGate) && !report.records.some((record) => record.rule === rule.id);
        if (report.records.length < 200 || firstGateRecord) report.records.push({ rule: rule.id, category: rule.category,
          selector: selectorFor(node), text: (node.textContent ?? '').trim().slice(0, 160), action: 'remove', reclaimedBodyPadding, ...(rule.host ? { host: rule.host } : {}), ...(rule.evidence ? { evidence: rule.evidence } : {}), ...(reclaimedVariables ? { reclaimedVariables } : {}) });
        else report.truncated = true;
        let parent = node.parentElement;
        orphanIdsIn(node);
        report.removed++;
        // A node that reappears where this rule removed one in an earlier sweep
        // belongs to a source runtime that re-renders it (a framework component
        // re-mounting its banner). Detaching it again fights that runtime and can
        // lock the page in a render loop, so hide it instead. Serialization
        // leaves hidden nodes out of the captured HTML.
        const place = `${rule.id} ${selectorFor(node)}`;
        if (removedEarlier.has(place)) {
          node.setAttribute(HIDDEN_ATTRIBUTE, rule.id);
          (node as HTMLElement).style?.setProperty('display', 'none', 'important');
          continue;
        }
        removedThisSweep.push(place);
        node.remove();
        // Reclaim a wrapper the removal left empty (an ad slot, or a service
        // widget's custom-element host), never a content landmark or mixed container.
        const reclaimsWrappers = rule.category === 'advertisement' || rule.category === 'provider-service';
        if (reclaimsWrappers) for (let depth = 0; depth < 4 && parent; depth++) {
          const label = rule.category === 'advertisement' ? /^(?:advertisement|advertising|sponsored)?$/i : /^$/;
          if (!(/^(DIV|SPAN|ASIDE)$/.test(parent.tagName) || parent.tagName.includes('-')) || parent.children.length ||
            !label.test((parent.textContent ?? '').trim())) break;
          const ancestor = parent.parentElement;
          orphanIdsIn(parent);
          parent.remove();
          parent = ancestor;
        }
      }
    }
  };
  const sweep = () => {
    removeMatching();
    for (const place of removedThisSweep) removedEarlier.add(place);
    removedThisSweep = [];
    stripOrphanedCss();
  };
  sweep();
  let scheduled = false;
  let rounds = 0;
  const observer = new MutationObserver(() => {
    if (scheduled) return;
    // Exhausting the observation budget on an animating page (sliders, lazy
    // images, entrance transitions) says nothing about cleanliness: it only
    // means the observer stopped watching. `sweepSourceCleanup()` runs before
    // every serialization and `readSourceCleanup()` runs an authoritative final
    // sweep, so this stays a diagnostic in `truncated`
    // rather than a `failures` entry that would fail an otherwise-clean copy.
    if (++rounds > 100) { report.truncated = true; observer.disconnect(); return; }
    scheduled = true;
    queueMicrotask(() => { scheduled = false; sweep(); });
  });
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'id', 'src', 'href', 'data-ad-slot'] });
  host.__dlaCleanup = { report, observer, sweep };
  if (recovered) report.recovered = true;
  return report;
}

/** Same-document reloads one install waits through; baseline capture replays at most this many. */
const INSTALL_RELOADS = 4;

/**
 * Install the policy on the page's current document. A source that reloads its
 * own document (baseline capture replays same-document reloads) can commit the
 * new document while the install is still queued; the install then waits for
 * that document to load and installs there. A different document still fails.
 */
export async function applySourceCleanup(page: Page, policy: CleanupPolicy, opts: { recovered?: boolean } = {}): Promise<CleanupReport> {
  await ensurePageHelpers(page);
  validateCleanupPolicy(policy);
  const address = documentRequestUrl(page.url());
  for (let reloads = 0; ; reloads++) {
    try {
      return await page.evaluate(installCleanupInPage, { policy, ...(opts.recovered ? { recovered: true } : {}) });
    } catch (error) {
      if (reloads >= INSTALL_RELOADS || !/Execution context was destroyed/i.test(String(error)) || documentRequestUrl(page.url()) !== address) throw error;
      await page.waitForLoadState('load');
    }
  }
}

/**
 * Run the installed cleanup once more, now. The mutation observer stops after
 * its round budget, so a page that re-renders a credit or ad later is only
 * clean after an explicit sweep. Call this immediately before serializing the
 * document.
 *
 * When the in-page state is gone the source re-initialized its document after
 * the policy was installed (a builder runtime reloading or rebooting itself —
 * the same-URL reload never reaches the route-drift guard, so everything down
 * to serialization runs on the fresh document). With a policy in hand the
 * sweep reinstalls on the document that is about to be serialized instead of
 * silently leaving it dirty; the fresh report carries `recovered` so the
 * evidence shows the reinstallation. Without a policy it is left alone.
 */
export async function sweepSourceCleanup(page: Page, policy?: CleanupPolicy): Promise<void> {
  const present = await page.evaluate(() => {
    const state = (window as unknown as { __dlaCleanup?: { sweep: () => void } }).__dlaCleanup;
    state?.sweep();
    return Boolean(state);
  });
  if (!present && policy) await applySourceCleanup(page, policy, { recovered: true });
}

/** Per-document bound for cleaning a document acquired without a browser render. */
export const ACQUIRED_DOCUMENT_CLEANUP_TIMEOUT_MS = 30_000;

/**
 * Apply the policy to a document the capture acquired without rendering it
 * (governed HTTP acquisition), through the same in-page mechanics browser
 * capture installs, so every document written to `website/` is cleaned by one
 * implementation and carries the same evidence. The document is served at its
 * own URL (host and credit rules resolve links against it) with scripts
 * disabled: it is never executed, only matched. Stylesheets the capture already
 * stored are served so layout-dependent rules see the source's styles; every
 * other request is refused. The original markup is returned untouched when
 * nothing was removed.
 */
export async function cleanAcquiredDocument(browser: Browser, input: {
  url: string;
  html: string;
  policy: CleanupPolicy;
  stylesheet?: (url: string) => string | undefined;
  timeoutMs?: number;
}): Promise<{ html: string; report: CleanupReport }> {
  validateCleanupPolicy(input.policy);
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1440, height: 900 } });
  try {
    context.setDefaultTimeout(input.timeoutMs ?? ACQUIRED_DOCUMENT_CLEANUP_TIMEOUT_MS);
    context.setDefaultNavigationTimeout(input.timeoutMs ?? ACQUIRED_DOCUMENT_CLEANUP_TIMEOUT_MS);
    const page = await context.newPage();
    let served = false;
    await page.route('**/*', async (route) => {
      const request = route.request();
      if (!served && request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        served = true;
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: input.html });
      }
      const css = request.resourceType() === 'stylesheet' ? input.stylesheet?.(request.url()) : undefined;
      return css === undefined ? route.abort() : route.fulfill({ status: 200, contentType: 'text/css; charset=utf-8', body: css });
    });
    await page.goto(input.url, { waitUntil: 'load' });
    await applySourceCleanup(page, input.policy);
    const report = await readSourceCleanup(page, input.policy);
    const changed = report.removed > 0 || Boolean(report.strippedCssRules);
    return { html: changed ? await page.content() : input.html, report };
  } finally {
    await context.close().catch(() => {});
  }
}

/** The access-gate rule (see `CleanupRule.accessGate`) this report recorded a removal for. */
export function accessGateRemoval(report: CleanupReport, policy: CleanupPolicy): { rule: string; provider: string } | undefined {
  for (const record of report.records) {
    const gate = policy.rules.find((rule) => rule.id === record.rule)?.accessGate;
    if (gate) return { rule: record.rule, provider: gate.provider };
  }
  return undefined;
}

/** Thrown inside the page; the message must stay in sync across the evaluate
 *  boundary, where Playwright delivers it as `page.evaluate: Error: …`. */
const MISSING_EVIDENCE_MESSAGE = 'Source cleanup evidence is missing';

function isMissingCleanupEvidence(error: unknown): boolean {
  return error instanceof Error && error.message.includes(MISSING_EVIDENCE_MESSAGE);
}

export async function readSourceCleanup(page: Page, policy?: CleanupPolicy): Promise<CleanupReport> {
  try {
    return await page.evaluate(() => {
      const state = (window as unknown as { __dlaCleanup?: { report: CleanupReport; sweep: () => void } }).__dlaCleanup;
      if (!state) throw new Error('Source cleanup evidence is missing');
      state.sweep();
      state.report.unknowns = [];
      const frames = document.querySelectorAll('iframe,object,embed').length;
      if (frames) state.report.unknowns.push(`${frames} retained embedded surface(s) were not inspected internally for advertising`);
      const shadows = [...document.querySelectorAll('*')].filter((node) => node.shadowRoot).length;
      if (shadows) state.report.unknowns.push(`${shadows} shadow root(s) were not inspected internally`);
      return state.report;
    });
  } catch (error) {
    // Same recovery as the pre-serialization sweep, at the authoritative read:
    // a re-initialization that lands after the sweep still has cleanup run on
    // the document the capture is reporting for, so one lost in-page state no
    // longer fails a route whose artifacts are otherwise clean.
    if (!policy || !isMissingCleanupEvidence(error)) throw error;
    return applySourceCleanup(page, policy, { recovered: true });
  }
}
