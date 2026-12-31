/**
 * Link expansion: offer the links of finished routes to the queue.
 *
 * Expansion reads actual rendered artifacts. The normal navigation/capture
 * contract proves local documents and external boundaries; successful HTML is
 * never reduced to a classification-only probe. With a linked frontier the
 * candidates are grouped, ranked and admitted; without one, up to 32 are
 * inspected so export can name absent or external links. Same-site router
 * destinations the route-navigation probe observed (`interactions.routeNavigation`)
 * are candidates like anchors, so a page reached only through a header button
 * or a router-driven nav anchor with an empty href is admitted under the same
 * scope, budget and template-sampling rules.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserContext } from 'playwright';
import { createSourceContext, sourceContextOptions } from '../browser-kit/index.js';
import { attributeSourceDocuments, getSourceResponse } from '../browser-kit/source-traffic.js';
import { resolveDocumentReferences } from '../document-resource-base.js';
import { orElse } from '../failure-class.js';
import { inspectSourceDocument, SOURCE_LINK_PROBE_REQUEST_MS, SOURCE_NAVIGATION_LIMITS } from '../source-navigation.js';
import { stateChangingAction } from '../url/action-url.js';
import { slugify } from '../url/index.js';
import { routeInScope } from '../url/route-scope.js';
import { documentRequestUrl } from '../url/route-key.js';
import type { CaptureRun, RenderedDocument } from './capture-run.js';
import { capturedAt } from './route-plan.js';
import type { RoutePool } from './route-pool.js';
import { onSiteOrigin } from './same-origin.js';
import { sameOriginPageAnchors } from './unscheduled-anchors.js';

/** Unscheduled same-scope links, each at the shallowest depth it was found. */
interface LinkCandidates {
	urls: Set< string >;
	depths: Map< string, number >;
}

export async function expandLinks( run: CaptureRun, pool: RoutePool, completedUrls: string[], rendered?: { url: string; document: RenderedDocument } ): Promise< void > {
	// Deadline-kept profiles are in the manifest before links are read from it.
	await Promise.allSettled( run.lifecycle.partialCommitWrites );
	// Do not spend more source requests on link inspection after a stall.
	if ( run.lifecycle.deadlines.stalled || run.inventory.urls.every( url => run.config.source.governors?.forOrigin( url ).blockedClient ) ) return;
	const candidates = collectLinkCandidates( run, completedUrls, rendered );
	const { filterLinkedRouteOmissions } = run.config.pool;
	if ( filterLinkedRouteOmissions && candidates.urls.size ) {
		candidates.urls = new Set( await filterLinkedRouteOmissions( [ ...candidates.urls ] ) );
	}
	if ( run.inventory.frontier ) await admitLinkCandidates( run, pool, candidates );
	else if ( candidates.urls.size ) await inspectLinkCandidates( run, candidates.urls );
}

/**
 * Routes the caller took out of the browser pass (verified template members
 * derived after capture) still link to the rest of the site: their document,
 * the one derivation reads, offers its links exactly as a finished route's.
 */
export async function expandDeferredLinks( run: CaptureRun, pool: RoutePool, deferredUrls: string[] ): Promise< void > {
	const { deferredDocument } = run.config.pool;
	if ( ! deferredDocument ) return;
	for ( const url of deferredUrls ) {
		const document = await deferredDocument( url );
		if ( document ) await expandLinks( run, pool, [], { url, document } );
	}
}

function collectLinkCandidates( run: CaptureRun, completedUrls: string[], rendered?: { url: string; document: RenderedDocument } ): LinkCandidates {
	const { routeScope } = run.config.source;
	const { frontier, urls, entryUrl, spellings } = run.inventory;
	const { serverLinks } = run.evidence;
	// A scheme-only variant (http:// of an https route) is the same route: key
	// every candidate on the entry origin so it collapses into the canonical one.
	const onEntryOrigin = ( link: string ): string => {
		const moved = onSiteOrigin( link, entryUrl );
		return moved ? documentRequestUrl( moved.href ) : link;
	};
	const scheduled = new Set( urls.map( documentRequestUrl ) );
	const candidates: LinkCandidates = { urls: new Set(), depths: new Map() };
	const addServerLinks = ( url: string ): void => {
		for ( const serverLink of [ ...serverLinks.get( url ) ?? [] ].map( onEntryOrigin ) ) {
			const link = routeInScope( serverLink, routeScope ) ? spellings.of( serverLink ) : serverLink;
			if ( routeInScope( link, routeScope ) && ! scheduled.has( documentRequestUrl( link ) ) ) {
				candidates.urls.add( link );
				candidates.depths.set( link, 1 + ( frontier?.depths.get( url ) ?? 0 ) );
			}
		}
	};
	const addAnchors = ( url: string, anchors: string[] ): void => {
		for ( const anchor of anchors.map( onEntryOrigin ) ) {
			if (!routeInScope(anchor, routeScope)) continue;
			const link = spellings.of( anchor );
			if ( ! scheduled.has( documentRequestUrl( link ) ) ) {
				candidates.urls.add(link);
				candidates.depths.set(link, Math.min(candidates.depths.get(link) ?? Infinity, 1 + (frontier?.depths.get(url) ?? 0)));
			}
		}
	};
	if ( rendered ) {
		addServerLinks( rendered.url );
		addAnchors( rendered.url, sameOriginPageAnchors( resolveDocumentReferences( rendered.document.html, rendered.document.url, rendered.document.baseUrl ), rendered.url ) );
	}
	for ( const url of completedUrls ) {
		addServerLinks( url );
		// A router destination the route-navigation probe observed is a link the
		// page offers through a button or an empty-href anchor: discovered exactly
		// like an anchor.
		const origin = new URL( url ).origin;
		addAnchors( url, ( run.artifacts.manifest.getEntry( url )?.interactions?.routeNavigation ?? [] ).map( route => new URL( route.url ) ).filter( link => link.origin === origin ).map( link => ( link.hash = '', link.href ) ) );
		for ( const html of savedDocuments( run, url ) ) {
			const entry = run.artifacts.manifest.getEntry( url )!;
			const collectionLinks = ( entry.interactions?.components ?? [] ).flatMap( component => component.collection?.members.flatMap( member => member.url ? [ member.url ] : [] ) ?? [] ).filter( link => new URL( link ).origin === new URL( url ).origin );
			addAnchors( url, [ ...sameOriginPageAnchors( html, url ), ...collectionLinks ] );
		}
	}
	return candidates;
}

/** A finished route's saved desktop document, and its phone document when the frontier reads both. */
function savedDocuments( run: CaptureRun, url: string ): string[] {
	const { outputDir } = run.config.run;
	const entry = run.artifacts.manifest.getEntry( url );
	if ( ! entry?.html ) return [];
	const documents: Array<{ path: string; document?: { url?: string; baseUrl?: string } }> = [ { path: join( outputDir, entry.html ), document: entry.documents?.desktop } ];
	if ( run.inventory.frontier && ( ! run.site.reflowViewports || entry.mobileHtml ) ) documents.push( { path: join( outputDir, entry.mobileHtml ?? join( 'html-mobile', `${ entry.slug }.html` ) ), document: entry.documents?.mobile } );
	return documents.filter( ( { path } ) => existsSync( path ) )
		.map( ( { path, document } ) => resolveDocumentReferences( readFileSync( path, 'utf8' ), document?.url ?? url, document?.baseUrl ) );
}

async function admitLinkCandidates( run: CaptureRun, pool: RoutePool, candidates: LinkCandidates ): Promise< void > {
	const frontier = run.inventory.frontier!;
	const { urls, routeBudget } = run.inventory;
	const { probeLinkedRouteAliases, groupLinkedRoutes, prioritizePendingRoutes } = run.config.pool;
	if ( probeLinkedRouteAliases && candidates.urls.size ) {
		const aliases = await probeLinkedRouteAliases( [ ...candidates.urls ] );
		frontier.registerAliases( aliases );
	}
	if ( groupLinkedRoutes && candidates.urls.size && ! routeBudget?.closed() ) {
		const aliases = await groupLinkedRoutes( [ ...candidates.urls ] );
		if ( aliases ) frontier.registerAliases( aliases );
	}
	const rankedCandidates = groupLinkedRoutes && prioritizePendingRoutes ? prioritizePendingRoutes( [ ...candidates.urls ] ) : candidates.urls;
	for (const url of rankedCandidates) run.queue.enqueue(url, candidates.depths.get(url)!);
	if ( groupLinkedRoutes && prioritizePendingRoutes ) {
		urls.splice( pool.cursor, urls.length - pool.cursor, ...prioritizePendingRoutes( urls.slice( pool.cursor ) ) );
	}
}

/** A context that requests source documents as the capture's own browser does, without rendering them. */
export async function createLinkProbeContext( run: CaptureRun ): Promise< BrowserContext > {
	const { source } = run.config;
	const { entryUrl } = run.inventory;
	const browser = run.browser.current;
	const context = await createSourceContext( browser, await sourceContextOptions( browser, entryUrl, { publicUrlsOnly: source.publicUrlsOnly, governors: source.governors } ), { governors: source.governors, sourceUrl: entryUrl, sourceTelemetry: source.sourceTelemetry } );
	attributeSourceDocuments( context, 'link-probe' );
	return context;
}

/** One document's status and redirect outcome, each request bounded. */
export function inspectLink( run: CaptureRun, context: BrowserContext, url: string ): ReturnType< typeof inspectSourceDocument > {
	const { source } = run.config;
	return inspectSourceDocument(url, async (current, timeout) => {
		const response = await getSourceResponse(context, current, {maxRedirects: 0, maxRetries: 0, timeout: Math.min(SOURCE_LINK_PROBE_REQUEST_MS, timeout)});
		try { return {url: current, status: response.status(), headers: response.headers(), body: await response.text()}; }
		finally { await response.dispose(); }
	}, source.publicUrlsOnly, SOURCE_NAVIGATION_LIMITS.timeoutMs, source.routeScope);
}

/** Without a frontier, record which links are absent (404/410) or external so export can name them. */
async function inspectLinkCandidates( run: CaptureRun, candidates: Set< string > ): Promise< void > {
	const { manifest } = run.artifacts;
	let context: BrowserContext | undefined;
	try {
		context = await createLinkProbeContext( run );
		// Inspecting an action URL performs the action; export names it instead.
		for ( const url of [ ...candidates ].filter( url => ! stateChangingAction( url ) ).slice(0, 32) ) {
			try {
				// A plain rerun must not trust a prior probe when the source changed.
				const prior = manifest.getEntry( url );
				if ( prior ) await manifest.updateEntry( url, { ...prior, externalRedirect: undefined, sourceAbsentStatus: undefined } );
				const inspected = await inspectLink( run, context, url );
				if (inspected.status === 404 || inspected.status === 410) await manifest.updateEntry(url, {slug: prior?.slug ?? await manifest.claimSlug(slugify(url)), capturedAt: capturedAt(), sourceAbsentStatus: inspected.status});
				else if (inspected.boundary) await manifest.updateEntry(url, {slug: prior?.slug ?? await manifest.claimSlug(slugify(url)), capturedAt: capturedAt(), externalRedirect: true});
			} catch {
				// Unknown outcomes remain blocking uncaptured links at export.
			}
		}
	} catch {
		// Inspection is evidence-only; a browser/session failure leaves links unresolved.
	} finally {
		await context?.close().catch( orElse( undefined ) );
	}
}
