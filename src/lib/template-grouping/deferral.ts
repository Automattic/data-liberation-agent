import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Browser, BrowserContext, BrowserContextOptions } from 'playwright';
import { mapPool, withTimeout } from '../concurrency.js';
import { interactionReportMismatch, projectInteractionReport } from '../interaction-projection.js';
import { authoredBaseUrl } from '../document-resource-base.js';
import { fetchTemplateDocument } from './fetch.js';
import { pathWithin } from '../portable-assets.js';
import { normalizedUrl } from '../url/route-key.js';
import type { SiteRouteScope } from '../../platform/types.js';
import type { InteractionStatesReport } from '../screenshot/interaction-capture.js';
import type { SourceRequestGovernors } from '../source-request-governor.js';
import { decide, deferralConcurrency, TEMPLATE_DECISION_TABLE, TEMPLATE_DEFERRAL_LIMITS, templateVerificationMember, type MemberDeferralFacts } from './decisions.js';
import type { TemplateGroup, TemplateIdentity, TemplateStyleNormalization } from './fingerprint.js';

/**
 * Template-scaled browser capture (#784). The browser pass captures each
 * multi-member cluster's representative and verification member first. As
 * soon as both are on disk, this verifies the cluster in the background
 * (derive the verification member, compare it with its real capture) and
 * checks every pending member's derivation gates. A member that passes is
 * deferred: the browser pass skips it and post-capture derivation produces
 * it. Nothing is deferred until its own document passed, so an unverified
 * cluster or a gated member takes the ordinary full capture. Tail members
 * wait outside the browser pool until the cluster check has settled.
 */
/** Where a cluster's slot documents come from. */
export type MemberDocumentSource = 'server' | 'rendered';

export type MemberDocument = { html: string } | { unavailable: string };

/**
 * A captured document profile's browser identity, for a light render of a
 * member as that profile saw it (a phone render for a phone document).
 * Omitted, a light render uses the source identity at desktop width.
 */
export interface RenderProfile {
	id: string;
	identity?: import('../screenshot/capture-profiles.js').ReplayBrowserIdentity;
	viewport: { width: number; height: number };
}

type Group = Pick< TemplateGroup, 'size' | 'representative' | 'members' >;

/** A captured route's document profiles, as the browser pass stored them. */
export type CapturedProfiles = NonNullable< import('../screenshot/manifest-queue.js').ManifestEntry['profiles'] >;

/**
 * A representative profile document post-capture derivation also derives for
 * every member (the phone document of a dual-device capture). `server` is set
 * when the profile's identity received its own server document: the member's
 * profile document then derives from that pair, with a light render as that
 * profile for its runtime media.
 */
interface ProfileDocument {
	repProcessedHtml: string;
	render: RenderProfile;
	server?: { userAgent: string; repServerHtml: string };
}

export interface TemplateClusterDeferralInput {
	sourceUrl: string;
	outputDir: string;
	routeScope?: SiteRouteScope;
	governors: SourceRequestGovernors;
	templateIdentity?: TemplateIdentity;
	styleNormalization?: TemplateStyleNormalization;
	rewriteDerivedMedia?: import('../../adapters/page-actions.js').LiberationHooks['rewriteDerivedMedia'];
	/**
	 * The adapter's derivation contract, the same post-capture derivation
	 * applies: a member deferred here has no browser capture to fall back on.
	 */
	runtimeWidgetSelectors?: readonly string[];
	canonicalizeHtml?: ( html: string ) => string;
	runtimeStateClasses?: readonly RegExp[];
	/** No light render starts after this instant. */
	deadline?: number;
	onDeferred?: ( url: string ) => void;
	reserveDeadline?: () => number | undefined;
}

/** `variant` is a light render's profile id, or the user agent a server document was requested with. */
function documentKey( url: string, source: MemberDocumentSource, variant?: string ): string {
	return `${ source }${ variant ? `:${ variant }` : '' } ${ normalizedUrl( url ) }`;
}

export class TemplateClusterDeferral {
	private readonly captured = new Map< string, string >();
	private readonly interactions = new Map< string, InteractionStatesReport >();
	private readonly capturedProfiles = new Map< string, CapturedProfiles >();
	private readonly started = new Set< string >();
	private readonly settled = new Set< string >();
	private readonly activeChecks = new Set< Promise< void > >();
	/** Deferred members and the document source their derivation reads. */
	private readonly deferred = new Map< string, MemberDocumentSource >();
	private readonly documents = new Map< string, Promise< MemberDocument > >();
	private readonly checks: Promise< void >[] = [];
	private readonly prefetchQueue: string[] = [];
	private prefetching = 0;
	private browser?: Promise< Browser >;
	private identity?: Promise< BrowserContextOptions >;
	private closing = false;

	constructor( private readonly input: TemplateClusterDeferralInput, private readonly groups: () => readonly Group[] ) {}

	/** The browser pass captured `url`; `htmlPath` is its desktop document. */
	routeCaptured( url: string, htmlPath: string | undefined, interactions?: InteractionStatesReport, profiles?: CapturedProfiles ): void {
		const file = this.outputFile( htmlPath );
		if ( ! file ) return;
		this.captured.set( normalizedUrl( url ), file );
		if ( interactions ) this.interactions.set( normalizedUrl( url ), interactions );
		if ( profiles ) this.capturedProfiles.set( normalizedUrl( url ), profiles );
		for ( const group of this.groups() ) {
			// The member route ranking admits beside the representative, and the one
			// post-capture derivation verifies against: any other member is not on
			// disk until the browser reaches the cluster's tail, so its check (and
			// the light renders a runtime-rewritten cluster needs) would never run.
			const verifier = templateVerificationMember( group.members, group.representative );
			const step = decide( TEMPLATE_DECISION_TABLE.deferral.clusterCheck, {
				size: group.size, started: this.started.has( group.representative ), verifier,
				representativeCaptured: this.captured.has( normalizedUrl( group.representative ) ),
				verifierCaptured: verifier !== undefined && this.captured.has( normalizedUrl( verifier ) ),
			} ).outcome;
			if ( step !== 'start' || ! verifier ) continue;
			this.started.add( group.representative );
			const check = this.check( group, verifier ).catch( error => {
				process.stderr.write( `[template-clusters] deferral check for ${ group.representative } failed: ${ error instanceof Error ? error.message : String( error ) }\n` );
			} ).finally( () => {
				this.settled.add( group.representative );
				this.activeChecks.delete( check );
			} );
			this.activeChecks.add( check );
			this.checks.push( check );
		}
	}

	/** Whether the browser pass skips `url` for post-capture derivation. */
	defers( url: string ): boolean {
		return this.deferred.has( normalizedUrl( url ) );
	}

	/**
	 * A deferred member's document, the one post-capture derivation reads:
	 * the browser pass never opens the member, so its links come from here.
	 */
	async deferredDocument( url: string ): Promise< { html: string; url: string; baseUrl: string } | undefined > {
		const source = this.deferred.get( normalizedUrl( url ) );
		if ( ! source ) return undefined;
		const document = await this.document( url, source );
		return 'html' in document ? { html: document.html, url, baseUrl: authoredBaseUrl( document.html, url ) } : undefined;
	}

	/** Tail members wait for their seeds and the resulting verification check. */
	pending( url: string ): boolean {
		const key = normalizedUrl( url );
		const captured = this.captured.has( key );
		return decide( TEMPLATE_DECISION_TABLE.deferral.memberPending, {
			captured,
			unsettledTailMember: ! captured && this.groups().some( group => group.size >= 2 && ! this.settled.has( group.representative )
				&& normalizedUrl( group.representative ) !== key
				&& normalizedUrl( templateVerificationMember( group.members, group.representative ) ?? group.representative ) !== key
				&& group.members.some( member => normalizedUrl( member ) === key ) ),
		} ).outcome;
	}

	/** No promise when seeds failed to capture: callers may fall back to browser capture once idle. */
	waitForCheck(): Promise< void > | undefined {
		return this.activeChecks.size ? Promise.race( this.activeChecks ) : undefined;
	}

	/** A member's slot document, memoized: post-capture derivation reuses the check's document. */
	document( url: string, source: MemberDocumentSource, profile?: RenderProfile, deadline?: number ): Promise< MemberDocument > {
		return source === 'server' ? this.serverDocument( url ) : this.memoized( documentKey( url, source, profile?.id ), () => this.render( url, profile, deadline ) );
	}

	/** A route's server document, memoized per user agent like every document the check reads. */
	private serverDocument( url: string, userAgent?: string ): Promise< MemberDocument > {
		return this.memoized( documentKey( url, 'server', userAgent ), () => this.fetch( url, userAgent ) );
	}

	private memoized( key: string, load: () => Promise< MemberDocument > ): Promise< MemberDocument > {
		let document = this.documents.get( key );
		if ( ! document ) this.documents.set( key, document = load() );
		return document;
	}

	/**
	 * A memoized document, without starting one. Fetches started here end
	 * with the light-render window, so post-capture derivation fetches a
	 * server document the deferral does not hold within its own deadline.
	 */
	held( url: string, source: MemberDocumentSource, variant?: string ): Promise< MemberDocument > | undefined {
		return this.documents.get( documentKey( url, source, variant ) );
	}

	/** Drop a consumed document. */
	release( url: string, source: MemberDocumentSource, variant?: string ): void {
		this.documents.delete( documentKey( url, source, variant ) );
	}

	/** Stop: no further render starts, running ones end with the browser. */
	async close(): Promise< void > {
		this.closing = true;
		await this.browser?.then( shared => shared.close(), () => {} ).catch( () => {} );
		await Promise.allSettled( this.checks );
	}

	private async check( group: Group, verifier: string ): Promise< void > {
		const { deriveMemberDocument, compareDerivedWithCapture } = await import( './transplant.js' );
		const repProcessedHtml = this.capturedHtml( group.representative );
		const realHtml = this.capturedHtml( verifier );
		if ( repProcessedHtml === undefined || realHtml === undefined ) return;
		const derive = ( repServerHtml: string, memberServerHtml: string, memberRenderedHtml?: string, documents: { repProcessedHtml?: string; clusterKeyDocuments?: { repServerHtml: string; memberServerHtml: string } } = {} ) => deriveMemberDocument( { rewriteDerivedMedia: this.input.rewriteDerivedMedia, memberRenderedHtml, repServerHtml, repProcessedHtml, memberServerHtml, baseUrl: group.representative, templateIdentity: this.input.templateIdentity, styleNormalization: this.input.styleNormalization, runtimeWidgetSelectors: this.input.runtimeWidgetSelectors, canonicalizeHtml: this.input.canonicalizeHtml, ...documents } );
		let source: MemberDocumentSource | undefined;
		let repServerHtml = '';
		let verifiedHtml = '';
		for ( const candidate of [ 'server', 'rendered' ] as const ) {
			const [ rep, member ] = await Promise.all( [ this.document( group.representative, candidate ), this.document( verifier, candidate ) ] );
			if ( ! ( 'html' in rep ) || ! ( 'html' in member ) ) continue;
			const media = this.input.rewriteDerivedMedia ? await this.document( verifier, 'rendered' ) : undefined;
			const derivation = derive( rep.html, member.html, media && 'html' in media ? media.html : undefined );
			if ( derivation.ok && compareDerivedWithCapture( { derivedHtml: derivation.html, realHtml, repServerHtml: rep.html, memberServerHtml: member.html, styleNormalization: this.input.styleNormalization, runtimeStateClasses: this.input.runtimeStateClasses, runtimeWidgetSelectors: this.input.runtimeWidgetSelectors, baseUrl: group.representative } ).equal ) {
				source = candidate;
				repServerHtml = rep.html;
				verifiedHtml = derivation.html;
				break;
			}
		}
		// Export wires menus, dialogs and galleries from the interaction report,
		// which derivation projects from the representative's. A deferred member
		// has no capture of its own, so the projection must reproduce the
		// verifier's. The verdict still stands: post-capture derivation derives
		// the members the browser budget omits.
		const interactionMismatch = source ? interactionReportMismatch( projectInteractionReport( repProcessedHtml, verifiedHtml, this.interactions.get( normalizedUrl( group.representative ) ) ), this.interactions.get( normalizedUrl( verifier ) ) ) : undefined;
		const verdict = decide( TEMPLATE_DECISION_TABLE.deferral.verdict, { verifiedFrom: source, interactionMismatch, rewritesMedia: Boolean( this.input.rewriteDerivedMedia ) } ).outcome;
		if ( ! source ) {
			process.stderr.write( `[template-clusters] deferral: ${ group.representative } did not verify; its members keep browser capture\n` );
			return;
		}
		if ( verdict !== 'defer-members' ) {
			process.stderr.write( `[template-clusters] deferral: ${ group.representative } verified from ${ source } documents; interaction states did not verify (${ interactionMismatch }), so members keep browser capture
` );
			if ( verdict === 'browser-prefetch-renders' ) this.prefetchRenders( group );
			return;
		}
		const startedAt = Date.now();
		// A deferred member leaves the browser pass, so every document
		// post-capture derivation derives for it must pass here first.
		const profiles = await this.profileDocuments( group.representative, source === 'server' ? repServerHtml : undefined );
		const pending = group.members.filter( url => ! this.captured.has( normalizedUrl( url ) ) );
		const step = ( facts: MemberDeferralFacts ) => decide( TEMPLATE_DECISION_TABLE.deferral.member, facts ).outcome;
		await mapPool( pending, deferralConcurrency( { rendered: source === 'rendered', rewritesMedia: Boolean( this.input.rewriteDerivedMedia ), governorConcurrency: this.input.governors.forOrigin( this.input.sourceUrl ).concurrency } ), async url => {
			if ( this.captured.has( normalizedUrl( url ) ) || ( this.input.reserveDeadline?.() ?? Infinity ) <= Date.now() ) return;
			const member = await this.document( url, source );
			const media = this.input.rewriteDerivedMedia ? await this.document( url, 'rendered' ) : undefined;
			const mediaHtml = media && 'html' in media ? media.html : undefined;
			if ( ! ( 'html' in member ) ) return void step( { document: 'unavailable' } );
			if ( step( { document: 'available', desktopDerives: derive( repServerHtml, member.html, mediaHtml ).ok } ) === 'browser' ) return;
			const profilesDerive = async () => {
				for ( const profile of profiles ) {
					if ( ! profile.server ) {
						if ( ! derive( repServerHtml, member.html, mediaHtml, { repProcessedHtml: profile.repProcessedHtml } ).ok ) return false;
						continue;
					}
					const [ memberServer, render ] = await Promise.all( [
						this.serverDocument( url, profile.server.userAgent ),
						this.input.rewriteDerivedMedia ? this.document( url, 'rendered', profile.render ) : undefined,
					] );
					if ( ! ( 'html' in memberServer ) ) return false;
					const clusterKeyDocuments = { repServerHtml, memberServerHtml: member.html };
					if ( ! derive( profile.server.repServerHtml, memberServer.html, render && 'html' in render ? render.html : undefined, { repProcessedHtml: profile.repProcessedHtml, clusterKeyDocuments } ).ok ) return false;
				}
				return true;
			};
			if ( step( { document: 'available', desktopDerives: true, profilesDerive: await profilesDerive() } ) !== 'defer' ) return;
			this.deferred.set( normalizedUrl( url ), source );
			this.input.onDeferred?.( url );
			// Keep the memoized results (including unavailable/declined renders):
			// post-capture derivation must not navigate this member a second time.
		} );
		const deferred = pending.filter( url => this.defers( url ) ).length;
		process.stderr.write( `[template-clusters] deferral: ${ group.representative } verified from ${ source } documents; ${ deferred } of ${ pending.length } pending members deferred, ${ Date.now() - startedAt }ms\n` );
	}

	/**
	 * Light renders of a verified cluster's members the browser pass has not
	 * captured, started beside it without holding those members back. Light
	 * renders stop at the capture deadline, which post-capture derivation
	 * usually reaches after the browser pass: rendered now, the documents are
	 * memoized for the members its budget omits. The browser takes members in
	 * ranking order, so renders start from the other end. One queue serves
	 * every cluster, within the light-render concurrency.
	 */
	private prefetchRenders( group: Group ): void {
		this.prefetchQueue.push( ...group.members.filter( url => ! this.captured.has( normalizedUrl( url ) ) ).reverse() );
		this.drainPrefetch();
	}

	private drainPrefetch(): void {
		while ( this.prefetching < TEMPLATE_DEFERRAL_LIMITS.renderConcurrency && this.prefetchQueue.length ) {
			const url = this.prefetchQueue.shift()!;
			if ( this.closing || this.captured.has( normalizedUrl( url ) ) ) continue;
			this.prefetching++;
			this.checks.push( this.document( url, 'rendered' ).then( () => {}, () => {} ).finally( () => {
				this.prefetching--;
				this.drainPrefetch();
			} ) );
		}
	}

	/**
	 * The representative's profile documents post-capture derivation derives
	 * members for: each non-desktop captured document, with its own server
	 * pair where the profile's identity received a different server document.
	 * Without `repServerHtml` (a cluster verified from rendered documents),
	 * profiles derive from the desktop pair.
	 */
	private async profileDocuments( representative: string, repServerHtml: string | undefined ): Promise< ProfileDocument[] > {
		const { compareServerHtml } = await import( '../screenshot/device-mode.js' );
		const servers = new Map< string, Promise< string | undefined > >();
		const documents: ProfileDocument[] = [];
		for ( const [ key, profile ] of Object.entries( this.capturedProfiles.get( normalizedUrl( representative ) ) ?? {} ) ) {
			const file = key === 'desktop' ? undefined : this.outputFile( profile.html );
			if ( ! file || ! existsSync( file ) ) continue;
			const { userAgent } = profile;
			if ( repServerHtml !== undefined && userAgent && ! servers.has( userAgent ) ) {
				servers.set( userAgent, this.serverDocument( representative, userAgent ).then( fetched => 'html' in fetched && compareServerHtml( repServerHtml, fetched.html ) === 'different' ? fetched.html : undefined ) );
			}
			const server = userAgent ? await servers.get( userAgent ) : undefined;
			documents.push( {
				repProcessedHtml: readFileSync( file, 'utf8' ),
				render: { id: key, identity: profile.identity, viewport: profile.viewport },
				...( server !== undefined && userAgent ? { server: { userAgent, repServerHtml: server } } : {} ),
			} );
		}
		return documents;
	}

	private outputFile( path: string | undefined ): string | undefined {
		const file = path ? resolve( this.input.outputDir, path ) : undefined;
		return file && pathWithin( this.input.outputDir, file ) ? file : undefined;
	}

	private capturedHtml( url: string ): string | undefined {
		const file = this.captured.get( normalizedUrl( url ) );
		return file && existsSync( file ) ? readFileSync( file, 'utf8' ) : undefined;
	}

	private async fetch( url: string, userAgent?: string ): Promise< MemberDocument > {
		try {
			const response = await fetchTemplateDocument( url, { governors: this.input.governors, deadline: this.input.reserveDeadline ? Math.min( this.input.deadline ?? Infinity, this.input.reserveDeadline() ?? Infinity ) : this.input.deadline, timeoutMs: TEMPLATE_DEFERRAL_LIMITS.requestTimeoutMs, userAgent } );
			if ( response.status < 200 || response.status >= 300 ) return { unavailable: `HTTP ${ response.status }` };
			return { html: response.body.toString( 'utf8' ) };
		} catch ( error ) {
			return { unavailable: error instanceof Error ? error.message : String( error ) };
		}
	}

	/**
	 * A light render: navigation, bounded settle/media hydration and one DOM read,
	 * without the full capture's probes, width sweep or serialization, which
	 * the representative's captured document already supplies. For runtimes
	 * that rewrite server content per member (a gallery counter, a status line
	 * written from page data), which server HTML cannot carry.
	 */
	private async render( url: string, profile?: RenderProfile, workDeadline = Infinity ): Promise< MemberDocument > {
		// A light render loads the member's full runtime and media beside the
		// browser pass. While the source's throttle episode paces requests,
		// renders would queue ahead of the browser pass's own navigations, so
		// they wait it out. Pacing that has become persistent (the source
		// throttled again after recovering) or outlasts the render budget
		// leaves the members to browser capture.
		const governor = this.input.governors.forOrigin( this.input.sourceUrl );
		const limit = Math.min( this.input.deadline ?? Infinity, this.input.reserveDeadline?.() ?? Infinity, workDeadline );
		const throttled = governor.isPaced && ! this.closing && ! await governor.awaitUnpaced( Math.min( limit, Date.now() + TEMPLATE_DEFERRAL_LIMITS.renderMs ) );
		const deadline = Math.min( limit, Date.now() + TEMPLATE_DEFERRAL_LIMITS.renderMs );
		const admission = decide( TEMPLATE_DECISION_TABLE.deferral.lightRender, { throttled, closing: this.closing, deadlinePassed: deadline <= Date.now() } ).outcome;
		if ( admission !== 'render' ) return { unavailable: admission };
		const startedAt = Date.now();
		const left = () => Math.max( 1, deadline - Date.now() );
		let context: BrowserContext | undefined;
		try {
			const { attributeSourceDocuments, connectBrowser, createSourceContext, sourceContextOptions } = await import( '../browser-kit/index.js' );
			const { navigateSourceDocument } = await import( '../source-navigation.js' );
			this.browser ??= connectBrowser( {} );
			const browser = await withTimeout( this.browser, left(), 'light render browser startup' );
			this.identity ??= sourceContextOptions( browser, this.input.sourceUrl, { publicUrlsOnly: true, governors: this.input.governors } );
			const options = await withTimeout( this.identity, left(), 'light render source identity' );
			context = await withTimeout( createSourceContext( browser, { ...options, ...profile?.identity, viewport: profile?.viewport ?? { width: 1440, height: 900 } }, { governors: this.input.governors, sourceUrl: this.input.sourceUrl } ), left(), 'light render context', late => late.close() );
			attributeSourceDocuments( context, 'light-render', url );
			const page = await context.newPage();
			const navigation = await navigateSourceDocument( page, url, { timeoutMs: left(), publicUrlsOnly: true, routeScope: this.input.routeScope } );
			if ( navigation.boundary || navigation.redirectedTo ) return { unavailable: `navigation left the route (${ navigation.redirectedTo ?? 'external boundary' })` };
			const status = navigation.response?.status() ?? 0;
			if ( status < 200 || status >= 300 ) return { unavailable: `HTTP ${ status }` };
			await page.waitForLoadState( 'networkidle', { timeout: Math.min( TEMPLATE_DEFERRAL_LIMITS.settleMs, left() ) } ).catch( () => {} );
			// Media may hydrate only on intersection. One bounded viewport walk,
			// inside this same render, keeps a single final DOM serialization.
			if ( this.input.rewriteDerivedMedia ) {
				const hydrationStartedAt = Date.now();
				await withTimeout( page.evaluate( async () => {
					const x = scrollX, y = scrollY;
					try {
						for ( let step = 0; step < 40; step++ ) {
							const top = step * innerHeight * 0.8;
							scrollTo( 0, top );
							await new Promise( resolve => setTimeout( resolve, 100 ) );
							if ( top + innerHeight >= document.documentElement.scrollHeight ) break;
						}
					} finally { scrollTo( x, y ); }
					await new Promise( resolve => setTimeout( resolve, 200 ) );
				} ), left(), 'light render media hydration' );
				process.stderr.write( `[timing] template light-render hydration ${ url } ${ Date.now() - hydrationStartedAt }ms\n` );
			}
			return { html: await withTimeout( page.content(), left(), 'light render DOM read' ) };
		} catch ( error ) {
			return { unavailable: error instanceof Error ? error.message : String( error ) };
		} finally {
			await context?.close().catch( () => {} );
			process.stderr.write( `[timing] template light-render ${ url }${ profile ? ` ${ profile.id }` : '' } ${ Date.now() - startedAt }ms\n` );
		}
	}
}
