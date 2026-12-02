/**
 * WordPress block names for pixel-region attribution.
 *
 * Compare attributes a failing pixel region to the deepest element owning all
 * of its tiles, then walks that element's ancestors asking the source adapter
 * for a component name (`LiberationHooks.regionLabel`). On a WordPress origin
 * the block wrapper class names that component: `wp-block-cover` is
 * `core/cover`. Layout state classes (`wp-block-group-is-layout-flex`) name a
 * variant, not the block, and are skipped.
 *
 * The factory is self-contained (see runtime-emoji.ts): compare builds it in
 * the page from `toString()`, so it may not reach module-level names.
 */
import type { RegionLabelSource } from '../page-actions.js';

function createWordPressBlockLabel(): ( classTokens: readonly string[] ) => string | undefined {
	return function wordpressBlockLabel( classTokens: readonly string[] ): string | undefined {
		const block = classTokens.find( token => /^wp-block-[a-z0-9]+(?:-[a-z0-9]+)*$/.test( token ) && ! token.includes( '-is-layout-' ) );
		return block ? `core/${ block.slice( 'wp-block-'.length ) }` : undefined;
	};
}

/** The block name an element's class tokens declare, or undefined. */
export const wordpressBlockLabel = createWordPressBlockLabel();

/** Factory source for in-page attribution; builds `wordpressBlockLabel`. */
export const WORDPRESS_BLOCK_LABEL: RegionLabelSource = { factorySrc: createWordPressBlockLabel.toString() };
