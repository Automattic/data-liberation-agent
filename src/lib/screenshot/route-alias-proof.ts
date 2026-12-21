/**
 * Alias phase: before a route opens its capture contexts, prove whether it is
 * an alias of another route whose document the capture already holds.
 *
 *   directory index   `/dir/index.html` whose response body equals `/dir/`'s
 *   rendered query    a query rendition whose rendered rel=canonical is its query-less route (#1077)
 */
import type { BrowserContext } from 'playwright';
import { createSourceContext, sourceContextOptions } from '../browser-kit/index.js';
import { attributeSourceDocuments } from '../browser-kit/source-traffic.js';
import { isIntegrityError, orElse } from '../failure-class.js';
import { navigateSourceDocument, SOURCE_NAVIGATION_LIMITS } from '../source-navigation.js';
import { documentRequestUrl } from '../url/route-key.js';
import type { OpenCaptureRun } from './capture-run.js';
import { renderedQueryAlias } from './load-baseline.js';

/** A source context in the desktop identity, on the harvested entry session. */
async function desktopSourceContext( run: OpenCaptureRun ): Promise< BrowserContext > {
	const { source } = run.config;
	const { entryUrl } = run.inventory;
	const browser = run.browser.current;
	const profile = run.profiles.desktopProfile ?? run.profiles.viewports[ 0 ];
	return createSourceContext( browser, run.profiles.contextOptions( profile, await sourceContextOptions( browser, entryUrl, { publicUrlsOnly: source.publicUrlsOnly, governors: source.governors } ) ), { governors: source.governors, sourceUrl: entryUrl, sourceTelemetry: source.sourceTelemetry } );
}

/**
 * URL spelling only selects candidates. Successful, byte-identical response
 * bodies prove equivalence. The proof is shared by every worker that asks.
 */
export function proveDirectoryIndexAlias( run: OpenCaptureRun, url: string ): Promise< string | undefined > {
	const { urls } = run.inventory;
	const directory = new URL( url );
	directory.pathname = directory.pathname.replace( /index\.html?$/i, '' );
	if ( ! directory.pathname.endsWith( '/' ) ) return Promise.resolve( undefined );
	const target = urls.find( candidate => documentRequestUrl( candidate ) === directory.href );
	const index = urls.find( candidate => {
		const parsed = new URL( candidate );
		return parsed.origin === directory.origin && parsed.search === directory.search &&
			parsed.pathname.replace( /index\.html?$/i, '' ) === directory.pathname && /\/index\.html?$/i.test( parsed.pathname );
	} );
	if ( ! target || ! index ) return Promise.resolve( undefined );
	const { proofs } = run.documentAliases;
	let proof = proofs.get( index );
	if ( ! proof ) {
		proof = proveIdenticalBodies( run, target, index );
		proofs.set( index, proof );
	}
	return proof.then( canonical => url === index ? canonical : undefined );
}

async function proveIdenticalBodies( run: OpenCaptureRun, target: string, index: string ): Promise< string | undefined > {
	const { source } = run.config;
	let context: BrowserContext | undefined;
	try {
		context = await desktopSourceContext( run );
		attributeSourceDocuments( context, 'alias-probe' );
		const bodies: Buffer[] = [];
		for ( const candidate of [ target, index ] ) {
			const page = await context.newPage();
			const navigation = await navigateSourceDocument( page, candidate, { publicUrlsOnly: source.publicUrlsOnly, routeScope: source.routeScope, timeoutMs: SOURCE_NAVIGATION_LIMITS.timeoutMs } );
			if ( navigation.boundary || navigation.redirectedTo || navigation.scriptNavigationUrl || navigation.response?.status() !== 200 ||
				! /\btext\/html\b/i.test( navigation.response.headers()[ 'content-type' ] ?? '' ) ) return undefined;
			bodies.push( await navigation.response.body() );
			await page.close();
		}
		if ( ! bodies[ 0 ].length || ! bodies[ 0 ].equals( bodies[ 1 ] ) ) return undefined;
		if ( run.referenceRoutes?.has( index ) ) run.referenceRoutes.add( target );
		run.config.evidence.onRouteAlias?.( index, target );
		run.documentAliases.notified.add( index );
		return target;
	} catch ( error ) {
		if ( isIntegrityError( error ) ) throw error; // failure-class: integrity
		// Inconclusive evidence leaves normal capture/retries in charge.
		return undefined;
	} finally {
		await context?.close().catch( orElse( undefined ) );
	}
}

/**
 * Query renditions can resolve from one rendered navigation. Done before the
 * device comparison pair opens, using the same canonical reader and alias
 * ownership path as baseline capture (#1077). Undefined when inconclusive.
 */
export async function proveRenderedQueryAlias( run: OpenCaptureRun, url: string ): Promise< string | undefined > {
	const { source, page: pageConfig } = run.config;
	const context = await desktopSourceContext( run );
	attributeSourceDocuments( context, 'alias-probe', url );
	run.lifecycle.track( url, context );
	let target: string | undefined;
	try {
		const page = await context.newPage();
		await pageConfig.initScript?.( page ).catch( orElse( undefined ) );
		const navigation = await navigateSourceDocument( page, url, { publicUrlsOnly: source.publicUrlsOnly, routeScope: source.routeScope, timeoutMs: SOURCE_NAVIGATION_LIMITS.timeoutMs } );
		if ( ! navigation.boundary && ! navigation.redirectedTo && ( navigation.response?.status() ?? 0 ) < 400 ) {
			target = await renderedQueryAlias( page, url, source.routeScope );
		}
	} catch {
		// An inconclusive early visit leaves the normal capture/retry path in charge.
	} finally {
		await context.close().catch( orElse( undefined ) );
		run.lifecycle.untrack( url, context );
	}
	return target;
}
