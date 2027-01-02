import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROUTE_CAPTURE_SKIPPED_BUDGET } from '../capture-usability.js';
import { mapPool } from '../concurrency.js';
import { decodeHtml } from '../decode-html.js';
import { orElse } from '../failure-class.js';
import { safeFetch } from '../media-fetch/safe-fetch.js';
import { ManifestQueue } from '../screenshot/manifest-queue.js';
import { CapturedResourceStore, resourceRequestHeaders } from '../screenshot/resource-capture.js';
import { SOURCE_DOCUMENT_MAX_BYTES } from '../source-document-policy.js';
import type { SourceRequestGovernors } from '../source-request-governor.js';
import { slugify } from '../url/index.js';
import { routeInScope, scopedRouteKey } from '../url/route-scope.js';
import type { BrowserPass } from './browser-pass.js';
import type { BrowserPassConfig } from './config.js';
import type { EntrySource } from './entry-source.js';
import type { RoutePlan } from './route-plan.js';

/** Fill browser-budget gaps with supplied documents, before the ordinary export reads the manifest. */
export async function fillSuppliedFiles( config: BrowserPassConfig, source: EntrySource, plan: RoutePlan, pass: BrowserPass, governors: SourceRequestGovernors ): Promise<void> {
	const origin = source.staticFileAliases?.origin;
	if ( ! origin ) return;
	const { screenshotResult } = pass;
	const skipped = screenshotResult.routeDiagnostics?.filter( row => row.code === ROUTE_CAPTURE_SKIPPED_BUDGET ) ?? [];
	if ( ! skipped.length ) return;
	const { outputDir, maxTotalBytes } = config;
	const manifest = new ManifestQueue( screenshotResult.manifestPath );
	await manifest.init();
	const key = ( url: string ) => scopedRouteKey( url, source.routeScope );
	const aliases = new Set( plan.aliases.map( alias => key( alias.url ) ) );
	const urls = [ ...new Set( skipped.map( row => row.url ) ) ].filter( url =>
		new URL( url ).origin === origin && routeInScope( url, source.routeScope ) && ! aliases.has( key( url ) ) && ! manifest.getEntry( url ) );
	if ( ! urls.length ) return;
	// No more browser work. Give bounded file and asset requests their own window,
	// since browser admission can close at (or run all the way to) its deadline.
	const signal = AbortSignal.timeout( 30_000 );
	const store = new CapturedResourceStore( outputDir, source.sourceUrl, ( url, maxBytes, timeoutMs ) =>
		safeFetch( url, { maxBytes, timeoutMs, signal, governors, category: 'subresource', headers: resourceRequestHeaders( url ) } ), maxTotalBytes );
	const acquired = await mapPool( urls, 6, async url => {
		const response = await safeFetch( url, {
			governors, signal, timeoutMs: 5000, maxBytes: SOURCE_DOCUMENT_MAX_BYTES, maxRedirects: 0,
		} ).catch( orElse( undefined ) );
		const contentType = response?.headers.get( 'content-type' ) ?? '';
		if ( ! response || response.status !== 200 || ! /^text\/html(?:;|$)/i.test( contentType ) ) return undefined;
		const html = decodeHtml( response.body, contentType );
		await store.captureDomDependencies( html, url );
		const slug = await manifest.claimSlug( slugify( url ) );
		const path = `screenshots/supplied/${ slug }.html`;
		mkdirSync( dirname( join( outputDir, path ) ), { recursive: true } );
		writeFileSync( join( outputDir, path ), html );
		await manifest.updateEntry( url, { slug, html: path, source: 'supplied_file', capturedAt: new Date().toISOString() } );
		return url;
	} );
	await store.flush();
	await manifest.flush();
	const supplied = new Set( acquired.filter( url => url !== undefined ) );
	screenshotResult.routeDiagnostics = screenshotResult.routeDiagnostics?.filter( row =>
		row.code !== ROUTE_CAPTURE_SKIPPED_BUDGET || ! supplied.has( row.url ) );
	screenshotResult.captured += supplied.size;
	screenshotResult.failed -= skipped.filter( row => supplied.has( row.url ) ).length;
}
