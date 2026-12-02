/**
 * WordPress-origin source knowledge.
 *
 * WordPress has no registered platform: a WordPress origin detects as
 * `unknown` and resolves to the default adapter, which composes these hooks.
 * Core capture and compare ask the adapter for them and never match WordPress
 * markup themselves.
 */
import type { LiberationHooks } from '../page-actions.js';
import { WORDPRESS_BLOCK_LABEL } from './block-label.js';
import { wordpressRuntimeEmoji } from './runtime-emoji.js';

export { wordpressBlockLabel, WORDPRESS_BLOCK_LABEL } from './block-label.js';
export { WORDPRESS_EMOJI_DECLARATION, wordpressRuntimeEmoji } from './runtime-emoji.js';

export const wordpressOriginHooks: Pick<LiberationHooks, 'runtimeEmoji' | 'regionLabel'> = {
	runtimeEmoji: wordpressRuntimeEmoji,
	regionLabel: WORDPRESS_BLOCK_LABEL,
};
