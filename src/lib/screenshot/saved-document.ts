/**
 * Saved documents opened offline: each loads from its captured bytes, every
 * request is answered from the capture, and no page script runs. Nothing
 * reaches the source. A document that misses something its layout depends on is
 * an error, never an approximate observation.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as cheerio from 'cheerio';
import type { Browser, BrowserContext, Page, Route } from 'playwright';
import { closeCrashedPages, SOURCE_CONTEXT_POLICY } from '../browser-kit/source-identity.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { orElse } from '../failure-class.js';
import { pathWithin } from '../portable-assets.js';
import { srcsetCandidates } from '../srcset.js';
import { describeBoxTreeMismatch, observeSavedBoxTree, type BoxTree } from './box-tree.js';
import { EMPTY_RESOURCE_BODY, type CapturedResourceEntry, type CapturedResourceManifest } from './resource-capture.js';

type Size = { width: number; height: number };

/** One stamped document and the device it is opened as; `name` labels the observed viewport. */
export interface SavedDocument { url: string; html: string; name: string; viewport: Size; isMobile: boolean; hasTouch: boolean; deviceScaleFactor: number;
	/**
	 * The reading stands beside a live one: an image without captured pixels is missing even when it
	 * declares its size, and entrance animations, long over on the live page, are finished.
	 */
	exact?: boolean }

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

/** Opens saved documents in one browser, sharing a context per device and size. */
export function savedDocuments( outputDir: string, pageMs: number ): { observe( browser: Browser, document: SavedDocument ): Promise< Omit< BoxTree, 'source_path' | 'source_hash' | 'scriptless_source_hash' > > } {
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

	const contexts = new Map< string, Promise< BrowserContext > >();
	const contextFor = ( browser: Browser, { viewport, isMobile, hasTouch, deviceScaleFactor }: SavedDocument ): Promise< BrowserContext > => {
		const options = { viewport, isMobile, hasTouch, deviceScaleFactor };
		const key = JSON.stringify( options );
		if ( ! contexts.has( key ) ) contexts.set( key, ( async () => {
			const context = await browser.newContext( { ...options, ...SOURCE_CONTEXT_POLICY, bypassCSP: false } );
			closeCrashedPages( context );
			context.setDefaultTimeout( pageMs );
			await installProbeIntrinsics( context );
			return context;
		} )() );
		return contexts.get( key )!;
	};

	return { async observe( browser, saved ) {
		const { url, html, name } = saved;
		const $ = cheerio.load( html );
		const documentUrl = url.split( '#' )[ 0 ]!;
		const base = $( 'base[href]' ).first().attr( 'href' );
		const sizes = saved.exact ? new Map< string, Size >() : declaredImageSizes( $, base === undefined ? documentUrl : new URL( base, documentUrl ).href );
		// A sheet stored per profile is named by its fragment, which no request carries.
		const stylesheets = new Map( $( 'link[href*="#"]' ).toArray().flatMap( link => {
			const href = $( link ).attr( 'href' )!;
			return resources[ href ] ? [ [ href.split( '#' )[ 0 ]!, resources[ href ] ] as const ] : [];
		} ) );
		const uncaptured: string[] = [];
		const page: Page = await ( await contextFor( browser, saved ) ).newPage();
		try {
			await page.route( '**/*', route => answer( route, documentUrl, html, sizes, stylesheets, uncaptured ).catch( orElse( undefined ) ) );
			await page.goto( documentUrl, { waitUntil: 'load' } );
			await page.evaluate( async () => {
				for ( const image of document.images ) image.loading = 'eager';
				await Promise.all( [ ...document.images ].map( image => image.decode().catch( () => {} ) ) );
				await document.fonts.ready;
			} );
			if ( saved.exact ) await page.evaluate( () => {
				// An endless animation has no end to finish at; it throws and keeps running, as it does live.
				for ( const animation of document.getAnimations() ) try { animation.finish(); } catch { /* endless */ }
			} );
			const missing = uncaptured[ 0 ] ?? await page.evaluate( missingMedia );
			if ( missing ) throw new Error( missing ); // failure-class: operational
			const observed = await observeSavedBoxTree( page, name );
			if ( 'mismatch' in observed ) throw new Error( describeBoxTreeMismatch( observed.mismatch ) ); // failure-class: operational
			return observed.tree;
		} finally {
			await page.close().catch( orElse( undefined ) );
		}
	} };
}
