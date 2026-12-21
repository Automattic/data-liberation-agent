import type { Page } from 'playwright';
import type { LiberationContext } from '../../adapters/page-actions.js';
import { orElse } from '../failure-class.js';
import { unwrapPreviewHarness } from './preview-harness.js';
import { selectInPlaceView } from './in-place-views.js';

export interface ApplyRemovalsOpts {
  removeSelectors?: string[];
  prepare?(page: Page, ctx: LiberationContext): Promise<void>;
  ctx: LiberationContext;
}

/**
 * Remove adapter-declared selectors from the live page, then run the optional
 * imperative hook. STRICTLY best-effort — mirrors dismissOverlays: a failure
 * here must never fail a screenshot. Runs in capturePerViewport after settle
 * and before any artifact (HTML/specs/screenshot) is captured. A proven
 * device-preview harness around the site is then unwrapped. An in-place
 * view route then replays its recorded clicks; that step is not best-effort,
 * since a page left on its resting view is not the view.
 */
export async function applyCaptureRemovals(page: Page, opts: ApplyRemovalsOpts): Promise<void> {
  const { removeSelectors, prepare, ctx } = opts;
  if (removeSelectors && removeSelectors.length > 0) {
    await page.evaluate((sels: string[]) => {
      for (const sel of sels) for (const el of Array.from(document.querySelectorAll(sel))) el.remove();
    }, removeSelectors).catch(orElse( undefined ));
  }
  if (prepare) await prepare(page, ctx).catch(orElse( undefined ));
  await unwrapPreviewHarness(page);
  await selectInPlaceView(page, ctx.url);
}
