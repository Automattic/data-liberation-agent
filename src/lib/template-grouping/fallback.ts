import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { mapPool, withTimeout } from '../concurrency.js';
import type { HttpAcquisitionProfile } from '../../platform/acquisition.js';
import type { SiteRouteScope } from '../../platform/types.js';
import type { RouteTimeBudget } from '../capture-time-budget.js';
import type { RouteDiagnostic } from '../capture-export-routes.js';
import type { SourceRequestGovernors } from '../source-request-governor.js';
import type { ManifestQueue, ManifestEntry } from '../screenshot/manifest-queue.js';
import { normalizedUrl } from '../url/route-key.js';
import { decide, fallbackDesktopVariant, HTTP_FALLBACK_BUDGET_MS, RUNTIME_RENDER_LIMITS, TEMPLATE_DECISION_TABLE } from './decisions.js';
import type { DiagnosticCode } from '../diagnostics/codes.js';
import * as cheerio from 'cheerio';
import { applyHydrationClassRules, hiddenMainContent, hidingSelectors, learnHydrationClassRules, type HydrationClassRule } from '../hydration-classes.js';
import type { CleanupPolicy } from '../source-cleanup.js';

/** Where the fallback's acquisition receipt and source documents live, next to `website/`. */
export const TEMPLATE_FALLBACK_DIR = 'template-fallback';

export interface EscalatedMember {
	url: string;
	gate: DiagnosticCode;
	reason: string;
	runtimeAnchor?: import('./transplant.js').SlotAnchor;
	/** Export slug, when the platform publishes one (structured content). */
	slug?: string;
}

export interface EscalationFallback {
	/** Members acquired as ordinary manifest entries (rendered for runtime gates). */
	acquired: string[];
	/** Why each remaining member's fallback failed, keyed by URL. */
	failed: Map< string, string >;
	diagnostics: RouteDiagnostic[];
	runtime: Map< string, { observed: boolean; reason?: string } >;
}

/**
 * Acquire escalated template-cluster members through the adapter's HTTP
 * acquisition profile, then render runtime-gated members without the expensive
 * full capture probes. One desktop document per member, every request paced
 * by the source request governor. An acquired document becomes an ordinary
 * manifest entry, so export, the content index and redirects see it like any
 * captured route. A member whose acquisition fails is returned in `failed`.
 */
export async function acquireEscalatedMembers( input: {
	outputDir: string;
	sourceUrl: string;
	routeScope?: SiteRouteScope;
	profile: HttpAcquisitionProfile;
	governors: SourceRequestGovernors;
	members: readonly EscalatedMember[];
	/** Canonical navigation targets precede ordinary templates and cluster members. */
	navigationTargets?: ReadonlySet< string >;
	clusterMemberUrls?: ReadonlySet< string >;
	queue: ManifestQueue;
	maxTotalBytes?: number;
	/** Absolute HTTP deadline; defaults to a fresh HTTP_FALLBACK_BUDGET_MS window. */
	deadline?: number;
	routeBudget?: RouteTimeBudget;
	/** Budget for runtime renders, measured from the start of that stage. */
	runtimeRenderBudgetMs?: number;
	/**
	 * The adapter's source cleanup policy, the one browser capture installs.
	 * Every acquired document is cleaned with it before it is written, and
	 * records the same per-route cleanup evidence. Defaults to the generic policy.
	 */
	cleanupPolicy?: CleanupPolicy;
} ): Promise< EscalationFallback > {
	const priority = ( member: EscalatedMember ) => decide( TEMPLATE_DECISION_TABLE.fallback.priority, {
		navigationTarget: Boolean( input.navigationTargets?.has( normalizedUrl( member.url ) ) ),
		budgetOmission: member.gate === 'route_omitted_by_budget',
		clusterMember: Boolean( input.clusterMemberUrls?.has( normalizedUrl( member.url ) ) ),
	} ).outcome;
	const budget = input.routeBudget?.reservesDerived ? input.routeBudget : undefined;
	const ranked = [ ...input.members ].sort( ( a, b ) => priority( a ) - priority( b ) );
	const result: EscalationFallback = { acquired: [], failed: new Map(), diagnostics: [], runtime: new Map() };
	const skip = ( url: string ) => {
		const row = budget!.derivedSkip( url );
		result.diagnostics.push( row );
		result.failed.set( url, row.reason );
	};
	const selected = budget?.selectDerived( ranked.map( member => member.url ) );
	const selectedUrls = selected && new Set( selected.map( normalizedUrl ) );
	const seen = new Set< string >();
	const members = selectedUrls ? ranked.filter( member => {
		const key = normalizedUrl( member.url );
		if ( seen.has( key ) ) return false;
		seen.add( key );
		if ( selectedUrls.has( key ) ) return true;
		skip( member.url );
		return false;
	} ) : ranked;
	if ( ! members.length ) return result;
	input = { ...input, members, deadline: Math.min( input.deadline ?? Date.now() + HTTP_FALLBACK_BUDGET_MS, budget?.derivedDeadline( selected ) ?? Infinity ) };
	const reserveExpired = ( url: string ) => Boolean( budget && ! budget.derivedFits( url ) );
	const batchExpired = () => Boolean( budget && ! budget.derivedTimeLeft( selected ) );
	const { acquireHttpDocuments } = await import( '../http-acquisition.js' );
	const { CapturedResourceStore, resourceRequestHeaders } = await import( '../screenshot/resource-capture.js' );
	const { slugify } = await import( '../url/index.js' );
	const { cleanAcquiredDocument, cleanupPolicy, cleanupPolicyForResponse } = await import( '../source-cleanup.js' );
	const failAll = ( reason: string ) => {
		for ( const member of input.members ) {
			if ( batchExpired() ) skip( member.url );
			else result.failed.set( member.url, reason );
		}
		return result;
	};
	const desktop = fallbackDesktopVariant( input.profile );
	const variants = input.profile.variants.filter( variant => variant.id === desktop );
	if ( ! variants.length ) return failAll( `acquisition profile ${ input.profile.id } declares no desktop variant` );
	// Learning only narrows to no rules; it never fails the fallback.
	const learning = learnSiteHydrationRules( input, variants[ 0 ]!.headers ).catch( (): HydrationClassRule[] => [] );
	let documents: Awaited< ReturnType< typeof acquireHttpDocuments > >[ 'documents' ];
	const fallbackDir = join( input.outputDir, TEMPLATE_FALLBACK_DIR );
	try {
		const acquired = await acquireHttpDocuments( {
			url: input.sourceUrl, urls: input.members.map( member => member.url ), routeScope: input.routeScope,
			outputDir: fallbackDir, profile: { ...input.profile, variants }, governors: input.governors, deadline: input.deadline,
		} );
		documents = acquired.documents;
	} catch ( error ) {
		return failAll( error instanceof Error ? error.message : String( error ) );
	}
	const byUrl = new Map( documents.map( document => [ document.url, document ] ) );
	const signal = input.deadline === undefined ? undefined : AbortSignal.timeout( Math.max( 1, input.deadline - Date.now() ) );
	const store = new CapturedResourceStore( input.outputDir, input.sourceUrl, signal ? async ( url, maxBytes, timeoutMs ) => {
		const { safeFetch } = await import( '../media-fetch/safe-fetch.js' );
		return safeFetch( url, { maxBytes, timeoutMs, signal, governors: input.governors, category: 'subresource', headers: resourceRequestHeaders( url ) } );
	} : undefined, input.maxTotalBytes );
	const sourcePath = ( url: string ): string | undefined => {
		const document = byUrl.get( url );
		return document?.status === 'acquired' && document.documentPath ? resolve( fallbackDir, document.documentPath ) : undefined;
	};
	const rendered = await renderRuntimeMembers( input, sourcePath, result.runtime );
	const hydrationRules = await learning;
	const sheetSelectors = new Map< string, string[] >();
	const linkedHidingSelectors = ( html: string, baseUrl: string ) => cheerio.load( html )( 'link[rel~="stylesheet"][href]' ).toArray().flatMap( link => {
		let url: string;
		try {
			url = new URL( link.attribs.href!, baseUrl ).href;
		} catch {
			return [];
		}
		if ( ! sheetSelectors.has( url ) ) sheetSelectors.set( url, hidingSelectors( store.storedText( url ) ?? '' ) );
		return sheetSelectors.get( url )!;
	} );
	// Documents written to website/ are cleaned like browser-captured routes;
	// one scripts-disabled browser serves every member, launched on first use.
	let cleanupBrowser: Promise< import('playwright').Browser > | undefined;
	const clean = async ( html: string, url: string, memberUrl: string ) => {
		const { connectBrowser } = await import( '../browser-kit/index.js' );
		cleanupBrowser ??= connectBrowser( {} );
		// Per-document host evidence, as load-baseline derives it for each response.
		const policy = cleanupPolicyForResponse( input.cleanupPolicy ?? cleanupPolicy(), undefined, html );
		const cleanup = async () => cleanAcquiredDocument( await cleanupBrowser!, { url, html, policy, stylesheet: sheet => store.storedText( sheet ) } );
		const cleaned = budget ? await withTimeout( cleanup(), Math.max( 1, budget.derivedTimeLeft( [ memberUrl ] ) ), 'HTTP fallback cleanup' ) : await cleanup();
		if ( cleaned.report.failures.length || cleaned.report.residual ) throw new Error( 'Source cleanup incomplete; see cleanup evidence' ); // failure-class: operational
		return { html: cleaned.html, cleanup: { policy, reports: [ cleaned.report ] } };
	};
	try {
		for ( const member of input.members ) {
			// Keep documents already acquired before the deadline, even when later
			// cluster requests exhausted it. Dependencies still use the HTTP signal.
			if ( reserveExpired( member.url ) ) { skip( member.url ); continue; }
			const document = byUrl.get( member.url );
			if ( ! document ) {
				result.failed.set( member.url, 'route is outside the adapter route scope' );
				continue;
			}
			if ( document.status !== 'acquired' || ! document.documentPath ) {
				if ( document.httpStatus === undefined && batchExpired() ) { skip( member.url ); continue; }
				if ( document.httpStatus === 404 || document.httpStatus === 410 ) {
					result.diagnostics.push( { code: 'route_not_found', url: member.url, reason: `HTTP ${ document.httpStatus }` } );
				}
				result.failed.set( member.url, `${ document.status }: ${ document.error ?? document.status }` );
				continue;
			}
			try {
				const hydrated = applyHydrationClassRules( rendered.get( member.url ) ?? readFileSync( sourcePath( member.url )!, 'utf8' ), hydrationRules ).html;
				const baseUrl = document.finalUrl ?? member.url;
				await store.captureDomDependencies( hydrated, baseUrl );
				if ( reserveExpired( member.url ) ) { skip( member.url ); continue; }
				const { html, cleanup } = await clean( hydrated, baseUrl, member.url );
				if ( reserveExpired( member.url ) ) { skip( member.url ); continue; }
				const hidden = hiddenMainContent( html, linkedHidingSelectors( html, baseUrl ) );
				if ( hidden ) {
					result.diagnostics.push( { code: HTTP_ROUTE_CONTENT_HIDDEN, url: member.url, reason: `main content matches the source's hiding rule \`${ hidden }\`; no class removal learned from a browser-captured route reveals it`, unit: 'route', severity: 'warning' } );
				}
				const slug = await input.queue.claimSlug( member.slug ?? slugify( member.url ) );
				const htmlPath = `screenshots/http/${ slug }.html`;
				const target = resolve( input.outputDir, htmlPath );
				mkdirSync( dirname( target ), { recursive: true } );
				writeFileSync( target, html );
				await input.queue.updateEntry( member.url, { slug, html: htmlPath, capturedAt: new Date().toISOString(), cleanup } as ManifestEntry );
				budget?.deliverDerived( member.url );
				result.acquired.push( member.url );
				for ( const region of document.browserRegions ?? [] ) {
					result.diagnostics.push( { code: 'http_browser_region_unobserved', url: member.url, reason: `${ document.variant }: ${ region.selector }: ${ region.reason }` } );
				}
			} catch ( error ) {
				if ( reserveExpired( member.url ) ) skip( member.url );
				else result.failed.set( member.url, error instanceof Error ? error.message : String( error ) );
			}
		}
	} finally {
		await store.flush();
		const close = cleanupBrowser?.then( shared => shared.close() ).catch( () => {} );
		if ( ! budget ) await close;
		else if ( close && budget.derivedTimeLeft() ) await withTimeout( close, budget.derivedTimeLeft(), 'HTTP fallback browser close' ).catch( () => {} );
	}
	return result;
}

/** An HTTP-acquired route whose main content the source's CSS still hides. */
export const HTTP_ROUTE_CONTENT_HIDDEN = 'http_route_content_hidden' satisfies DiagnosticCode;
/** Browser-captured routes whose server HTML is fetched to learn hydration classes. */
export const HYDRATION_SAMPLE_ROUTES = 3;

/**
 * Learn site-wide hydration class rules from browser-captured routes (the
 * entrypoint first): each route's server HTML against its captured DOM. A
 * failed fetch only narrows the sample.
 */
async function learnSiteHydrationRules( input: Parameters< typeof acquireEscalatedMembers >[ 0 ], headers: Record< string, string > | undefined ): Promise< HydrationClassRule[] > {
	const entrypoint = normalizedUrl( input.sourceUrl );
	const captured = input.queue.urls()
		.flatMap( url => {
			const path = input.queue.getEntry( url )?.html;
			// HTTP-acquired and template-derived documents never ran in a browser of their own.
			return path && ! /^screenshots\/(?:http|derived)\//.test( path ) ? [ { url, path } ] : [];
		} )
		.sort( ( a, b ) => Number( normalizedUrl( b.url ) === entrypoint ) - Number( normalizedUrl( a.url ) === entrypoint ) )
		.slice( 0, HYDRATION_SAMPLE_ROUTES );
	if ( ! captured.length ) return [];
	const { safeFetch } = await import( '../media-fetch/safe-fetch.js' );
	const { decodeHtml } = await import( '../decode-html.js' );
	const { SOURCE_DOCUMENT_MAX_BYTES } = await import( '../source-document-policy.js' );
	const origin = new URL( input.sourceUrl ).origin;
	const signal = AbortSignal.timeout( Math.max( 1, ( input.deadline ?? Date.now() + HTTP_FALLBACK_BUDGET_MS ) - Date.now() ) );
	const pairs = await Promise.all( captured.map( async ( { url, path } ) => {
		try {
			const response = await safeFetch( url, {
				governors: input.governors, signal, timeoutMs: 30_000, maxBytes: SOURCE_DOCUMENT_MAX_BYTES,
				headersForOrigin: requestOrigin => requestOrigin === origin ? headers : undefined,
			} );
			const contentType = response.headers.get( 'content-type' ) ?? '';
			if ( response.status < 200 || response.status >= 300 || ! /^text\/html(?:;|$)/i.test( contentType ) ) return [];
			return [ { server: decodeHtml( response.body, contentType ), captured: readFileSync( resolve( input.outputDir, path ), 'utf8' ) } ];
		} catch {
			return [];
		}
	} ) );
	return learnHydrationClassRules( pairs.flat() );
}

/**
 * Render each member whose empty server mount the runtime fills in Chromium and transplant only its filled
 * mount into the prepared HTTP document. The budget starts with this stage, so
 * earlier derivation rounds cannot spend it. Returns the transplanted documents.
 */
async function renderRuntimeMembers(
	input: Parameters< typeof acquireEscalatedMembers >[ 0 ],
	sourcePath: ( url: string ) => string | undefined,
	runtime: EscalationFallback[ 'runtime' ]
): Promise< Map< string, string > > {
	const members = input.members.filter( member => decide( TEMPLATE_DECISION_TABLE.fallback.runtimeRender, { gate: member.gate, acquired: Boolean( sourcePath( member.url ) ) } ).outcome );
	const rendered = new Map< string, string >();
	if ( ! members.length ) return rendered;
	const { attributeSourceDocuments, connectBrowser, createSourceContext, sourceContextOptions } = await import( '../browser-kit/index.js' );
	const { runtimeMountObserved, runtimeMountSelector, transplantRuntimeMount } = await import( './transplant.js' );
	const stageDeadline = Math.min( input.routeBudget?.reservesDerived ? input.deadline ?? Infinity : Infinity,
		Date.now() + ( input.runtimeRenderBudgetMs ?? RUNTIME_RENDER_LIMITS.budgetMs ) );
	let browser: Promise< import('playwright').Browser > | undefined;
	try {
		await mapPool( members, RUNTIME_RENDER_LIMITS.concurrency, async member => {
			let context: import('playwright').BrowserContext | undefined;
			let timer: ReturnType< typeof setTimeout > | undefined;
			try {
				const deadline = Math.min( stageDeadline, Date.now() + RUNTIME_RENDER_LIMITS.perMemberMs );
				if ( deadline <= Date.now() ) throw new Error( 'runtime render budget exhausted' ); // failure-class: operational
				const html = readFileSync( sourcePath( member.url )!, 'utf8' );
				const anchor = member.runtimeAnchor;
				const selector = anchor ? runtimeMountSelector( html, anchor ) : undefined;
				if ( ! anchor || ! selector ) throw new Error( 'runtime mount anchor does not resolve in the HTTP document' ); // failure-class: operational
				const left = () => Math.max( 1, deadline - Date.now() );
				browser ??= connectBrowser( {} );
				const shared = await withTimeout( browser, left(), 'runtime render browser startup' );
				const options = await withTimeout( sourceContextOptions( shared, input.sourceUrl, { governors: input.governors } ), left(), 'runtime render source identity' );
				context = await withTimeout( createSourceContext( shared, { ...options, viewport: { width: 1440, height: 900 } }, { governors: input.governors, sourceUrl: input.sourceUrl } ), left(), 'runtime render context', late => late.close() );
				attributeSourceDocuments( context, 'runtime-render', member.url );
				timer = setTimeout( () => { void context?.close().catch( () => {} ); }, left() );
				const page = await context.newPage();
				await page.goto( member.url, { waitUntil: 'domcontentloaded', timeout: left() } );
				// Lazy recommendations often start only when their mount enters view.
				const liveSelector = runtimeMountSelector( await page.content(), anchor );
				if ( liveSelector ) await page.locator( liveSelector ).scrollIntoViewIfNeeded( { timeout: left() } ).catch( () => {} );
				await page.waitForLoadState( 'networkidle', { timeout: Math.min( 1000, left() ) } ).catch( () => {} );
				let live = await page.content();
				while ( ! runtimeMountObserved( live, anchor ) && Date.now() < deadline ) {
					await page.waitForTimeout( Math.min( 100, left() ) );
					live = await page.content();
				}
				const transplanted = runtimeMountObserved( live, anchor ) ? transplantRuntimeMount( html, live, anchor ) : undefined;
				if ( ! transplanted || ! runtimeMountObserved( transplanted, anchor ) ) throw new Error( 'runtime mount remained empty' ); // failure-class: operational
				rendered.set( member.url, transplanted );
				runtime.set( member.url, { observed: true } );
			} catch ( error ) {
				runtime.set( member.url, { observed: false, reason: `unobserved runtime mount: ${ member.reason }; ${ error instanceof Error ? error.message : String( error ) }` } );
			} finally {
				clearTimeout( timer );
				await context?.close().catch( () => {} );
			}
		} );
	} finally {
		void browser?.then( shared => shared.close(), () => {} ).catch( () => {} );
	}
	return rendered;
}

