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
import type { Browser, BrowserContext, Page, Route } from 'playwright';
import { withTimeout } from '../concurrency.js';
import { SOURCE_CONTEXT_POLICY } from '../browser-kit/source-identity.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { pathWithin } from '../portable-assets.js';
import { boxTreePath, describeBoxTreeMismatch, observeSavedBoxTree, stampSavedNodeIds, writeBoxTree } from '../screenshot/box-tree.js';
import { EMPTY_RESOURCE_BODY, type CapturedResourceEntry, type CapturedResourceManifest } from '../screenshot/resource-capture.js';
import type { ManifestEntry } from '../screenshot/manifest-queue.js';
import { srcsetCandidates } from '../srcset.js';
import { DERIVED_MEASUREMENT_LIMITS } from './decisions.js';

interface PageDocument { profile: 'desktop' | 'mobile'; path: string; viewport: { width: number; height: number }; isMobile: boolean; hasTouch: boolean; deviceScaleFactor: number }
type Size = { width: number; height: number };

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

/**
 * The natural size of each image the media stage has yet to download, from the
 * dimensions its element declares. A width candidate is as wide as it says.
 */
function declaredImageSizes( $: cheerio.CheerioAPI, baseUrl: string ): Map< string, Size > {
	const sizes = new Map< string, Size >();
	$( 'img' ).each( ( _, element ) => {
		const width = Number.parseFloat( $( element ).attr( 'width' ) ?? '' ), height = Number.parseFloat( $( element ).attr( 'height' ) ?? '' );
		if ( ! ( width > 0 && height > 0 ) ) return;
		const add = ( reference: string, scale: number ) => {
			try { sizes.set( new URL( reference, baseUrl ).href.split( '#' )[ 0 ]!, { width: width * scale, height: height * scale } ); } catch { /* An invalid reference loads nothing. */ }
		};
		for ( const { url, size, density } of srcsetCandidates( $( element ).attr( 'srcset' ) ?? '' ) ) add( url, density ? size : size / width );
		const src = $( element ).attr( 'src' );
		if ( src ) add( src, 1 );
	} );
	return sizes;
}

/** Media the page's layout depends on and the capture does not hold. */
function missingMedia(): string | undefined {
	for ( const image of document.images ) if ( ( image.currentSrc || image.getAttribute( 'src' ) ) && ! image.naturalWidth && image.getClientRects().length ) return `image without captured pixels or declared dimensions: ${ image.currentSrc || image.src }`;
	for ( const video of document.querySelectorAll( 'video' ) ) if ( ! video.videoWidth && video.getClientRects().length && ! ( video.hasAttribute( 'width' ) && video.hasAttribute( 'height' ) ) ) return 'video without captured frames or declared dimensions';
	return undefined;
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
	const { resources, failures } = JSON.parse( readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' ) ) as CapturedResourceManifest;
	const empty = new Set( failures.filter( failure => failure.error === EMPTY_RESOURCE_BODY ).map( failure => failure.url ) );

	const answer = async ( route: Route, documentUrl: string, html: string, sizes: ReadonlyMap< string, Size >, stylesheets: ReadonlyMap< string, CapturedResourceEntry >, uncaptured: string[] ): Promise< void > => {
		const request = route.request();
		const url = request.url().split( '#' )[ 0 ]!;
		const headers = { 'access-control-allow-origin': '*' };
		if ( request.isNavigationRequest() ) {
			// The document's scripts already ran in the representative. Probes need eval.
			if ( request.frame().parentFrame() === null && url === documentUrl ) await route.fulfill( { contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': "script-src 'unsafe-eval'" }, body: html } );
			else await route.abort();
			return;
		}
		const resource = stylesheets.get( url ) ?? resources[ url ];
		const path = resource && resolve( outputDir, resource.path );
		if ( path && pathWithin( outputDir, path ) ) return route.fulfill( { path, contentType: resource.contentType, headers } );
		// The source answered this stylesheet with nothing: a valid no-op.
		if ( request.resourceType() === 'stylesheet' && empty.has( url ) ) return route.fulfill( { contentType: 'text/css', headers, body: '' } );
		const size = request.resourceType() === 'image' ? sizes.get( url ) : undefined;
		if ( size ) return route.fulfill( { contentType: 'image/svg+xml', headers, body: `<svg xmlns="http://www.w3.org/2000/svg" width="${ size.width }" height="${ size.height }"/>` } );
		// Chromium keeps a sheet object for a failed link, so the page cannot tell.
		if ( request.resourceType() === 'stylesheet' || request.resourceType() === 'font' ) uncaptured.push( `${ request.resourceType() } not captured: ${ url }` );
		return route.abort();
	};

	const measureDocument = async ( context: BrowserContext, url: string, saved: PageDocument ) => {
		const file = join( outputDir, saved.path );
		const $ = cheerio.load( readFileSync( file, 'utf8' ) );
		stampSavedNodeIds( $ );
		const html = $.html();
		const documentUrl = url.split( '#' )[ 0 ]!;
		const base = $( 'base[href]' ).first().attr( 'href' );
		const sizes = declaredImageSizes( $, base === undefined ? documentUrl : new URL( base, documentUrl ).href );
		// A sheet stored per profile is named by its fragment, which no request carries.
		const stylesheets = new Map( $( 'link[href*="#"]' ).toArray().flatMap( link => {
			const href = $( link ).attr( 'href' )!;
			return resources[ href ] ? [ [ href.split( '#' )[ 0 ]!, resources[ href ] ] as const ] : [];
		} ) );
		const uncaptured: string[] = [];
		const page: Page = await context.newPage();
		try {
			await page.route( '**/*', route => answer( route, documentUrl, html, sizes, stylesheets, uncaptured ).catch( () => {} ) );
			await page.goto( documentUrl, { waitUntil: 'load' } );
			await page.evaluate( async () => {
				for ( const image of document.images ) image.loading = 'eager';
				await Promise.all( [ ...document.images ].map( image => image.decode().catch( () => {} ) ) );
				await document.fonts.ready;
			} );
			const missing = uncaptured[ 0 ] ?? await page.evaluate( missingMedia );
			if ( missing ) throw new Error( missing ); // failure-class: operational
			const observed = await observeSavedBoxTree( page, saved.profile );
			if ( 'mismatch' in observed ) throw new Error( describeBoxTreeMismatch( observed.mismatch ) ); // failure-class: operational
			return { file, html, tree: observed.tree };
		} finally {
			await page.close().catch( () => {} );
		}
	};

	let browser: Browser | undefined;
	const contexts = new Map< string, Promise< BrowserContext > >();
	const contextFor = ( { viewport, isMobile, hasTouch, deviceScaleFactor }: PageDocument ): Promise< BrowserContext > => {
		const options = { viewport, isMobile, hasTouch, deviceScaleFactor };
		const key = JSON.stringify( options );
		if ( ! contexts.has( key ) ) contexts.set( key, ( async () => {
			const context = await browser!.newContext( { ...options, ...SOURCE_CONTEXT_POLICY, bypassCSP: false } );
			context.setDefaultTimeout( DERIVED_MEASUREMENT_LIMITS.pageMs );
			await installProbeIntrinsics( context );
			return context;
		} )() );
		return contexts.get( key )!;
	};
	const launch = input.launch ?? ( async () => ( await import( '../browser-kit/browser-kit.js' ) ).connectBrowser( {} ) );
	try {
		browser = await withTimeout( launch(), deadline - Date.now(), 'measurement browser launch', late => { void late.close().catch( () => {} ); } );
		const measurePage = async ( { url, documents }: typeof pages[ number ] ): Promise< void > => {
			const reason = spent();
			if ( reason ) { result.unmeasured.push( { url, reason } ); return; }
			try {
				const readings = await withTimeout( ( async () => {
					const taken = [];
					for ( const document of documents ) taken.push( await measureDocument( await contextFor( document ), url, document ) );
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
