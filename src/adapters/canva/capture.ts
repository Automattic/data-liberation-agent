// src/adapters/canva/capture.ts — Canva website viewer chrome.
import type { CleanupRule } from '../../lib/source-cleanup.js';

/**
 * The viewer runtime appends its own footer bar to every published page: a
 * "Terms & Support" and a "Privacy Policy" pill, a "Designed with Canva" pill
 * linking to canva.com, and the report and privacy dialogs those pills open
 * (with their backdrop). It ships its stylesheet in a `<style>` beside the bar
 * inside an unclassed wrapper. None of it is owner content, and the dialogs'
 * report flow only works on Canva.
 *
 * The bar is recognized by its viewer-owned controls (the report and privacy
 * buttons' ids, or a footer pill linking to canva.com), never by owner text.
 * The wrapper goes with it only when it holds nothing but that stylesheet and
 * the bar, so the chrome CSS leaves with its markup; otherwise only the bar is
 * removed.
 */
const viewerControl = ':is(#report_button,#privacy_policy_button,a.footer-pill[href*="canva.com"])';

export const canvaViewerChromeSelector = [
	`div:has(> style ~ .footer-overflow-container ${viewerControl}):not(:has(> :not(style,.footer-overflow-container)))`,
	`.footer-overflow-container:has(${viewerControl})`,
].join( ',' );

export const cleanupRules: CleanupRule[] = [
	{ id: 'canva-viewer-chrome', category: 'source-attribution', selector: canvaViewerChromeSelector },
];
