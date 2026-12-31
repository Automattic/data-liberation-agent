/**
 * The fluid baseline state every fluid collector receives as its receiver.
 * `fluid-baseline-facts.ts` creates it in one `evaluateHandle`
 * (`createFluidBaselineProbe`: inline-geometry readers and the role snapshot)
 * and extends the same object with `installFluidBaselineProjection` (bind,
 * replacement proof, reconcile, restore, cleanup) and
 * `installFluidBaselineAuthority` (activate, retain).
 *
 * It stays entirely in-page and has no decisions module: its readers and
 * `reconcile` run synchronously inside other collectors' tasks, including each
 * 16 ms rest poll, and `activate`/`retain` enforce learned authority from
 * MutationObserver callbacks, where no Node turn exists.
 */
import type { Frame, JSHandle, Page } from 'playwright';
import {
	createFluidBaselineProbe,
	installFluidBaselineAuthority,
	installFluidBaselineProjection,
	type FluidBaselineState,
} from './fluid-baseline-facts.js';

export type { FluidBaselineState } from './fluid-baseline-facts.js';

/** Marks inline properties owned by capture for projection onto the initial HTML. */
export const LEARNED_GEOMETRY_ATTRIBUTE = 'data-blocks-engine-capture-learned-geometry';

/**
 * Space-separated geometry properties whose learned authority an adapter
 * gives up on an element, because it has rewritten them with a relationship it
 * proved in the page. The authority consumes the marker the next time it
 * observes the element; the caller removes one it never observed.
 */
export const FLUID_RELEASE_ATTRIBUTE = 'data-blocks-engine-capture-fluid-release';

/** Geometry a restore returns to each role's recorded literal (custom properties too). */
const RESTORED_PROPERTIES = [ 'width', 'height', 'min-height', 'font-size', 'padding-top', 'clip-path', 'inset', 'top', 'left' ];
/** What a late clone of an active role inherits from its own finalized style. */
const CLONE_PROPERTIES = [ 'width', 'inset', 'top', 'left' ];
/** Attributes, besides `style`, whose change can leave or return a role's baseline state. */
const STATE_ATTRIBUTES = [ 'class', 'hidden', 'aria-hidden', 'aria-expanded' ];

/**
 * Capture-owned geometry belongs to a document role, not to a copied DOM id.
 *
 * One handle: the probe is created in one evaluate and extended in place by
 * the projection and authority installers (see `fluid-baseline-facts.ts`).
 */
export async function captureFluidBaseline( page: Page | Frame, attribute: string ): Promise< JSHandle< FluidBaselineState > > {
	const baseline = await page.evaluateHandle( createFluidBaselineProbe, { attribute } );
	await baseline.evaluate( installFluidBaselineProjection, { attribute, geometry: RESTORED_PROPERTIES } );
	await baseline.evaluate( installFluidBaselineAuthority, { release: FLUID_RELEASE_ATTRIBUTE, evidence: LEARNED_GEOMETRY_ATTRIBUTE, cloneProperties: CLONE_PROPERTIES, stateAttributes: STATE_ATTRIBUTES } );
	return baseline;
}
