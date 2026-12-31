import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSourcePage, launchChromium, sourceContextOptions } from './browser-kit/browser-kit.js';
import { captureSourceBehavior } from './screenshot/behavior-capture.js';
import { modelSourceBehavior, timeDependentTargets } from './behavior-model.js';
import { TimeoutError, withTimeout } from './concurrency.js';
import { isIntegrityError, orElse } from './failure-class.js';
import { sourceRequestContext } from './source-request-governor.js';
import { learnMotion, type LearnedMotion } from './learned-motion.js';
import { promoteLearnedMotion, type LearnedPromotion } from './learned-motion-promotion.js';
import { SOURCE_BEHAVIOR_REPORT_SCHEMA } from './diagnostics/schemas.js';

const FIRST_TIME = { at: '2031-02-03T04:17:00Z', timezone: 'UTC' };
const SECOND_TIME = { at: '2032-08-14T19:43:00Z', timezone: 'Europe/Berlin' };

/**
 * Longer than any observation that still makes progress: 30s to load, 15s to
 * settle and eight click replays. A page that blocks its own main thread (a
 * synchronous request the server never answers) leaves its evaluates pending
 * forever, and Playwright gives those no timeout.
 */
const OBSERVATION_TIMEOUT_MS = 240_000;
const CLOSE_TIMEOUT_MS = 10_000;

/**
 * Learn diagnosed behavior from the source itself (bounded site-wide browser
 * budget), then promote it only if the staged portable site reproduces it.
 */
export async function discoverCapturedBehavior( directory: string, observationTimeoutMs = OBSERVATION_TIMEOUT_MS, deadline?: number ): Promise< void > {
	const path = join( directory, 'source-interactivity.json' );
	if ( ! existsSync( path ) ) return;
	const source = JSON.parse( readFileSync( path, 'utf8' ) ) as { pages?: Array< { url: string; status: string } > };
	const pages = ( source.pages ?? [] ).filter( ( page ) => page.status === 'unreproduced' );
	const remaining = () => ( deadline ?? Infinity ) - Date.now();
	if ( ! pages.length || remaining() <= 0 ) return;
	const browser = deadline === undefined ? await launchChromium() : await withTimeout( launchChromium(), remaining(), 'behavior browser launch', late => { void late.close().catch( orElse( undefined ) ); } ).catch( error => {
		if ( !( error instanceof TimeoutError ) ) throw error; // failure-class: operational — preserve existing launch errors
		return undefined;
	} );
	if ( ! browser ) return;
	let closing: Promise< void > | undefined;
	const close = () => closing ??= browser.close().catch( orElse( undefined ) );
	const cutoff = deadline === undefined ? undefined : setTimeout( () => { void close(); }, Math.max( 1, Math.min( 2 ** 31 - 1, remaining() ) ) );
	const observations: Array< Record< string, unknown > > = [];
	const learned: Array< { url: string; learned: LearnedMotion } > = [];
	const failures: Array< { url: string; error: string } > = [];
	let promotion: LearnedPromotion | null = null;
	const attempts: Array< { sandboxCanvas: boolean; promoted: boolean; failures: string[] } > = [];
	try {
		for ( const { url } of pages.slice( 0, 4 ) ) {
			if ( remaining() <= 0 ) break;
			const open = async ( timezoneId: string ) => createSourcePage( browser, { ...await sourceContextOptions( browser, url ), timezoneId, viewport: { width: 1440, height: 900 } } );
			const page = await open( FIRST_TIME.timezone );
			const counterfactualPage = await open( SECOND_TIME.timezone );
			const loads = sourceRequestContext.getStore()?.documentLoads;
			for ( const purpose of [ 'behavior', 'behavior-counterfactual' ] ) loads?.record( 'loads', purpose, url );
			try {
				// A second controlled date and timezone separates time-derived text from editorial text.
				// Each page owns its context and clock, so the two observations run together.
				const [ evidence, counterfactual ] = await withTimeout( Promise.all( [
					captureSourceBehavior( page, url, { fixedTime: FIRST_TIME.at } ),
					captureSourceBehavior( counterfactualPage, url, { fixedTime: SECOND_TIME.at, maxClicks: 0 } ),
				] ), observationTimeoutMs, 'behavior observation' );
				const motion = learnMotion( evidence, counterfactual );
				learned.push( { url, learned: motion } );
				observations.push( {
					url, evidence, counterfactual, learned: motion,
					model: { ...modelSourceBehavior( evidence ), dynamicTime: timeDependentTargets( evidence, counterfactual ), timeProbe: { first: FIRST_TIME, second: SECOND_TIME } },
				} );
			} catch ( error ) {
				failures.push( { url, error: error instanceof Error ? error.message : String( error ) } );
			} finally {
				// The browser itself closes below, so a page that will not close must not hold the capture.
				await withTimeout( Promise.all( [ page.close(), counterfactualPage.close() ] ), CLOSE_TIMEOUT_MS, 'behavior page close' ).catch( orElse( undefined ) );
			}
		}
		if ( learned.length && remaining() > 0 ) {
			// Prefer running the source's own canvas code behind the content membrane;
			// if that does not verify, promote the learned motion alone with canvas as a residual.
			const canvas = learned.some( ( row ) => row.learned.unsupported.some( ( item ) => item.kind === 'canvas' ) );
			if ( canvas ) {
				const sandboxed = await promoteLearnedMotion( directory, learned, browser, { sandboxCanvas: true } );
				attempts.push( { sandboxCanvas: true, promoted: sandboxed.promoted, failures: sandboxed.failures } );
				if ( sandboxed.promoted ) promotion = sandboxed;
			}
			if ( remaining() > 0 ) promotion ??= await promoteLearnedMotion( directory, learned, browser );
		}
	} catch ( error ) {
		if ( remaining() > 0 || isIntegrityError( error ) ) throw error; // failure-class: operational — preserve existing discovery error handling
	} finally {
		clearTimeout( cutoff );
		if ( deadline === undefined ) await browser.close();
		else await withTimeout( close(), CLOSE_TIMEOUT_MS, 'behavior browser close' ).catch( orElse( undefined ) );
	}
	const receipt = existsSync( join( directory, 'portable-motion.json' ) ) ? JSON.parse( readFileSync( join( directory, 'portable-motion.json' ), 'utf8' ) ) as { unsupported?: Record< string, unknown[] > } : null;
	const residual = Object.values( receipt?.unsupported ?? {} ).some( ( rows ) => rows.length );
	writeFileSync( join( directory, 'source-behavior.json' ), JSON.stringify( {
		schema: SOURCE_BEHAVIOR_REPORT_SCHEMA, observed: observations.length,
		total: pages.length, omitted: Math.max( 0, pages.length - 4 ), observations, failures,
		promotion: promotion && { promoted: promotion.promoted, failures: promotion.failures, evidence: promotion.evidence, attempts },
		status: promotion?.promoted ? ( residual ? 'partially_translated' : 'translated' ) : 'observed_untranslated',
	}, null, 2 ) );
}
