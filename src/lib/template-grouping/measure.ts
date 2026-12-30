/**
 * Box trees for derived pages, measured offline.
 *
 * A derived page never opened in the browser, so nothing observed its boxes.
 * Its documents are complete, though, and so are the stylesheets, fonts and
 * shared images capture stored for its template: this stage loads each document
 * from disk at the viewport of the profile it stands for, answers every request
 * from the capture, and records the box tree a rendered page gets. No request
 * reaches the source and no page script runs.
 *
 * Evidence only. A page is measured whole or not at all: when any of its
 * documents misses something its layout depends on, or the stage runs out of
 * time, the page stays exactly as it was derived.
 */
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import * as cheerio from 'cheerio';
import type { Browser } from 'playwright';
import { withTimeout } from '../concurrency.js';
import { boxTreePath, stampSavedNodeIds, writeBoxTree } from '../screenshot/box-tree.js';
import { savedDocuments } from '../screenshot/saved-document.js';
import type { ManifestEntry } from '../screenshot/manifest-queue.js';
import { DERIVED_MEASUREMENT_LIMITS } from './decisions.js';

interface PageDocument { profile: 'desktop' | 'mobile'; path: string; viewport: { width: number; height: number }; isMobile: boolean; hasTouch: boolean; deviceScaleFactor: number }

export interface DerivedMeasurement {
	measured: string[];
	unmeasured: Array< { url: string; reason: string } >;
}

/** The documents export builds the page's sidecar from. */
function pageDocuments( entry: ManifestEntry ): PageDocument[] {
	return ( [ 'desktop', 'mobile' ] as const ).flatMap( profile => {
		const path = profile === 'desktop' ? entry.html : entry.mobileHtml;
		const recorded = entry.profiles?.[ profile ];
		return path && recorded ? [ { profile, path, viewport: recorded.viewport, ...recorded.browserProfile, deviceScaleFactor: recorded.deviceScaleFactor } ] : [];
	} );
}

export async function measureDerivedPages( input: {
	outputDir: string;
	urls: readonly string[];
	/** Epoch ms after which no page starts; the capture deadline. */
	deadline?: number;
	launch?: () => Promise< Browser >;
} ): Promise< DerivedMeasurement > {
	const outputDir = resolve( input.outputDir );
	const result: DerivedMeasurement = { measured: [], unmeasured: [] };
	const deadline = Math.min( input.deadline ?? Infinity, Date.now() + DERIVED_MEASUREMENT_LIMITS.budgetMs );
	const entries = ( JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as { entries: Record< string, ManifestEntry > } ).entries;
	const pages = input.urls.map( url => ( { url, documents: pageDocuments( entries[ url ]! ) } ) );
	// An earlier run's evidence describes the document it derived, not this one.
	for ( const { documents } of pages ) for ( const { path } of documents ) rmSync( boxTreePath( outputDir, path ), { force: true } );
	let bytes = 0;
	const spent = (): string | undefined => Date.now() >= deadline ? 'measurement time spent' : bytes >= DERIVED_MEASUREMENT_LIMITS.maxBytes ? 'box-tree bytes spent' : undefined;
	if ( ! pages.length || spent() ) return { ...result, unmeasured: pages.map( ( { url } ) => ( { url, reason: spent()! } ) ) };
	const saved = savedDocuments( outputDir, DERIVED_MEASUREMENT_LIMITS.pageMs );

	let browser: Browser | undefined;
	const launch = input.launch ?? ( async () => ( await import( '../browser-kit/browser-kit.js' ) ).connectBrowser( {} ) );
	try {
		browser = await withTimeout( launch(), deadline - Date.now(), 'measurement browser launch', late => { void late.close().catch( () => {} ); } );
		const measurePage = async ( { url, documents }: typeof pages[ number ] ): Promise< void > => {
			const reason = spent();
			if ( reason ) { result.unmeasured.push( { url, reason } ); return; }
			try {
				const readings = await withTimeout( ( async () => {
					const taken = [];
					for ( const document of documents ) {
						const file = join( outputDir, document.path );
						const $ = cheerio.load( readFileSync( file, 'utf8' ) );
						stampSavedNodeIds( $ );
						const html = $.html();
						taken.push( { file, html, tree: await saved.observe( browser!, { url, html, name: document.profile, ...document } ) } );
					}
					return taken;
				} )(), Math.min( DERIVED_MEASUREMENT_LIMITS.pageMs, deadline - Date.now() ), 'derived page measurement' );
				for ( const { file, html, tree } of readings ) {
					writeFileSync( file, html );
					writeBoxTree( outputDir, file, tree );
					bytes += statSync( boxTreePath( outputDir, relative( outputDir, file ) ), { throwIfNoEntry: false } )?.size ?? 0;
				}
				result.measured.push( url );
			} catch ( error ) {
				result.unmeasured.push( { url, reason: ( error instanceof Error ? error.message : String( error ) ).split( '\n' )[ 0 ]! } );
			}
		};
		let next = 0;
		await Promise.all( Array.from( { length: DERIVED_MEASUREMENT_LIMITS.concurrency }, async () => {
			while ( next < pages.length ) await measurePage( pages[ next++ ]! );
		} ) );
	} catch ( error ) {
		const settled = new Set( [ ...result.measured, ...result.unmeasured.map( row => row.url ) ] );
		const reason = error instanceof Error ? error.message : String( error );
		result.unmeasured.push( ...pages.filter( ( { url } ) => ! settled.has( url ) ).map( ( { url } ) => ( { url, reason } ) ) );
	} finally {
		if ( browser ) await withTimeout( browser.close(), 10_000, 'measurement browser close' ).catch( () => {} );
	}
	return result;
}
