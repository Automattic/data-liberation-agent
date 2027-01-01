import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright';
import type { SiteRouteScope } from '../../platform/types.js';
import { withTimeout } from '../concurrency.js';
import { documentRequestUrl } from '../url/route-key.js';
import type { SourceRequestGovernors } from '../source-request-governor.js';

/** Navigation, bounded settle and one DOM read, without the full capture pipeline. */
export class LightSourceRenderer {
	private browser?: Promise< Browser >;
	private identity?: Promise< BrowserContextOptions >;

	constructor( private readonly sourceUrl: string, private readonly governors: SourceRequestGovernors ) {}

	async read< T >( url: string, options: {
		deadline: number;
		settleMs: number;
		routeScope?: SiteRouteScope;
		context?: BrowserContextOptions;
		requireIdle?: boolean;
	}, read: ( page: Page, left: () => number ) => Promise< T > ): Promise< { value: T } | { unavailable: string } > {
		const left = () => Math.max( 1, options.deadline - Date.now() );
		let context: BrowserContext | undefined;
		try {
			const { attributeSourceDocuments, connectBrowser, createSourceContext, sourceContextOptions } = await import( './index.js' );
			const { navigateSourceDocument } = await import( '../source-navigation.js' );
			if ( Date.now() >= options.deadline ) return { unavailable: 'render-budget' };
			this.browser ??= connectBrowser( {} );
			const browser = await withTimeout( this.browser, left(), 'light render browser startup' );
			this.identity ??= sourceContextOptions( browser, this.sourceUrl, { publicUrlsOnly: true, governors: this.governors } );
			const identity = await withTimeout( this.identity, left(), 'light render source identity' );
			context = await withTimeout( createSourceContext( browser, { ...identity, ...options.context, viewport: options.context?.viewport ?? { width: 1440, height: 900 } }, { governors: this.governors, sourceUrl: this.sourceUrl } ), left(), 'light render context', late => late.close() );
			attributeSourceDocuments( context, 'light-render', url );
			const opening = context.newPage();
			const page = await ( options.requireIdle ? withTimeout( opening, left(), 'light render page' ) : opening );
			const navigating = navigateSourceDocument( page, url, { timeoutMs: left(), publicUrlsOnly: true, routeScope: options.routeScope, singleAttempt: options.requireIdle } );
			const navigation = await ( options.requireIdle ? withTimeout( navigating, left(), 'light render navigation' ) : navigating );
			if ( navigation.boundary || navigation.redirectedTo ) return { unavailable: `navigation left the route (${ navigation.redirectedTo ?? 'external boundary' })` };
			const status = navigation.response?.status() ?? 0;
			if ( status < 200 || status >= 300 ) return { unavailable: `HTTP ${ status }` };
			if ( options.requireIdle && ! /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test( navigation.response?.headers()[ 'content-type' ] ?? '' ) ) return { unavailable: 'not an HTML document' };
			const idle = await page.waitForLoadState( 'networkidle', { timeout: Math.min( options.settleMs, left() ) } ).then( () => true, () => false );
			if ( options.requireIdle && ( ! idle || navigation.subresourceLoss || Date.now() >= options.deadline || documentRequestUrl( page.url() ) !== documentRequestUrl( url ) ) ) return { unavailable: 'light render did not settle at the requested address in budget' };
			return { value: await withTimeout( read( page, left ), left(), 'light render DOM read' ) };
		} catch ( error ) {
			return { unavailable: error instanceof Error ? error.message : String( error ) };
		} finally {
			if ( context ) {
				const closed = context.close().catch( () => {} );
				if ( options.requireIdle ) await withTimeout( closed, left(), 'light render cleanup' ).catch( () => {} );
				else await closed;
			}
		}
	}

	async close( deadline?: number ): Promise< void > {
		const closed = this.browser?.then( browser => browser.close(), () => {} ).catch( () => {} );
		if ( ! closed ) return;
		if ( deadline !== undefined ) await withTimeout( closed, Math.max( 1, deadline - Date.now() ), 'light render browser cleanup' ).catch( () => {} );
		else await closed;
	}
}
