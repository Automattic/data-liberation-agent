import type { Page } from 'playwright';
import { chromeKey, type ChromeKeyParts } from '../replicate/chrome-key.js';
import {
  CHROME_FIDELITY_SCHEMA,
  type ChromeFidelity,
  type ChromeFidelityEntry,
  type ChromeRegion,
} from '../replicate/chrome-audit-types.js';
import { writeChromeFidelity } from '../replicate/chrome-fidelity-store.js';

export interface ChromeRow extends ChromeKeyParts {
  props: ChromeFidelityEntry['props'];
  box: { w: number; h: number };
}

/** Pure: turn raw browser-emitted rows into a keyed, region-grouped ChromeFidelity. */
export function assembleChromeFidelity(sourceUrl: string, rows: ChromeRow[]): ChromeFidelity {
  const regions: ChromeFidelity['regions'] = {};
  for (const r of rows) {
    const entry: ChromeFidelityEntry = { key: chromeKey(r), props: r.props, box: r.box };
    (regions[r.region as ChromeRegion] ??= []).push(entry);
  }
  return { schema: CHROME_FIDELITY_SCHEMA, sourceUrl, regions };
}

/**
 * Run in-browser to walk top-level header/footer/nav chrome elements and return
 * a flat array of rows with computed styles + bounding-box dimensions.
 *
 * Nested chrome roots (e.g. a <nav> inside a <header>) are NOT treated as
 * independent regions — only roots that have no chrome ancestor are processed,
 * avoiding double-counting. The root element itself is recorded as pathIndex [].
 *
 * Cap: 400 elements per chrome root so the serialization stays bounded even on
 * heavily-nested nav trees.
 *
 * Integration-tested via the screenshotter; no unit test (would require a real
 * browser).
 */
export async function extractChromeRows(
  page: Page,
  properties: readonly string[],
): Promise<ChromeRow[]> {
  const propsArr = [...properties];
  // page.evaluate serializes the return value via structured-clone.
  // Using `as unknown` to avoid overly-strict TS inference on the raw result
  // from the browser evaluate; we guard with Array.isArray before use.
  const raw = (await page.evaluate(
    (props: string[]) => {
      const CHROME_TAGS = new Set(['header', 'footer', 'nav']);
      // html-carry.ts strips exactly these non-rendered tags from the source HTML;
      // excluding them here keeps source/built pathIndex values aligned so that
      // the same element gets the same chromeKey on both sides.
      const SKIP_TAGS: Record<string, number> = { script:1, style:1, noscript:1, template:1, base:1, link:1, meta:1 };

      // Collect all chrome roots
      const allRoots = Array.from(
        document.querySelectorAll('header, footer, nav'),
      ) as HTMLElement[];

      // Keep only top-level roots (not nested inside another chrome root).
      // A root is top-level when no ancestor has a chrome tag name.
      const topRoots = allRoots.filter((root) => {
        let el = root.parentElement;
        while (el) {
          if (CHROME_TAGS.has(el.tagName.toLowerCase())) return false;
          el = el.parentElement;
        }
        return true;
      });

      const rows: {
        region: string;
        pathIndex: number[];
        tag: string;
        className: string;
        props: Record<string, string>;
        box: { w: number; h: number };
      }[] = [];

      for (const root of topRoots) {
        const region = root.tagName.toLowerCase();
        let count = 0;
        const MAX = 400;

        function walk(el: HTMLElement, pathIndex: number[]): void {
          if (count >= MAX) return;
          count++;

          const style = window.getComputedStyle(el);
          const elProps: Record<string, string> = {};
          for (const p of props) {
            elProps[p] = style.getPropertyValue(p).trim();
          }

          const rect = el.getBoundingClientRect();
          rows.push({
            region,
            pathIndex,
            tag: el.tagName.toLowerCase(),
            className: typeof el.className === 'string' ? el.className : '',
            props: elProps,
            box: { w: Math.round(rect.width), h: Math.round(rect.height) },
          });

          const children = (Array.from(el.children) as HTMLElement[]).filter(
            (c) => !SKIP_TAGS[c.tagName.toLowerCase()],
          );
          for (let i = 0; i < children.length; i++) {
            if (count >= MAX) break;
            walk(children[i], [...pathIndex, i]);
          }
        }

        walk(root, []);
      }

      return rows;
    },
    propsArr,
  )) as unknown;

  // Guard: in tests the mock may return a non-array; treat that as no rows.
  return Array.isArray(raw) ? (raw as ChromeRow[]) : [];
}

/**
 * Node-side wrapper: extract chrome rows from the live page, assemble a
 * ChromeFidelity document, and persist it atomically to outputDir.
 * Returns the number of rows captured.
 */
export async function captureChromeFidelity(
  page: Page,
  sourceUrl: string,
  outputDir: string,
  properties: readonly string[],
): Promise<number> {
  const rows = await extractChromeRows(page, properties);
  const fid = assembleChromeFidelity(sourceUrl, rows);
  writeChromeFidelity(outputDir, fid);
  return rows.length;
}
