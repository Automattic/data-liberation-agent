// src/adapters/claude-artifact/entry.ts
//
// A Claude artifact share link opens claude.ai's viewer, not the artifact: a
// top bar ("Content is user-generated and unverified") over an iframe. The
// artifact itself is a plain static site served on its own frame origin,
// `https://<uuid>.frame.claudeusercontent.com/_f/<version>/`. The viewer's
// server HTML names the frame host but not the version, which only its client
// script knows, so resolving the link means loading the viewer once and taking
// the frame navigation it starts. A private artifact renders a sign-in prompt
// and never starts one.
import { connectBrowser, desktopContextOptions } from '../../lib/browser-kit/browser-kit.js';
import { createSourceContext } from '../../lib/browser-kit/source-identity.js';
import { assertPublicHttpUrl } from '../../lib/media-fetch/safe-fetch.js';
import { rejectedNavigationReason } from '../../lib/screenshot/navigation-rejection.js';
import type { PlatformEntryResolver } from '../../platform/types.js';

export const CLAUDE_FRAME_HOST = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.frame\.claudeusercontent\.com$/;
/** The artifact's own documents: one published version of its files. */
const FRAME_SITE_PATH = /^\/_f\/[A-Za-z0-9-]+\//;
/** Viewer bookkeeping on the frame navigation; the document serves the same without it. */
const FRAME_RUNTIME_PARAM = /^__frame_/;
const BASE58_ID = '[1-9A-HJ-NP-Za-km-z]{8,}';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SHARE_PATHS = [
	new RegExp( `^/artifact/${ BASE58_ID }/?$` ),
	new RegExp( `^/code/artifact/${ UUID }/?$`, 'i' ),
	new RegExp( `^/public/artifacts/${ UUID }/?$`, 'i' ),
];
const VIEWER_LOAD_TIMEOUT_MS = 30_000;
const FRAME_TIMEOUT_MS = 60_000;
const POLL_MS = 500;
const PRIVATE_TEXT = 'Sign in to view this page';
const CHALLENGE_TITLE = 'Just a moment...';

export const PRIVATE_ARTIFACT_MESSAGE = 'This Claude artifact is private. Publish or share it publicly, then import its link again.';

export function isClaudeArtifactShareUrl( url: URL ): boolean {
	return url.protocol === 'https:' && url.hostname === 'claude.ai' && ! url.port && SHARE_PATHS.some( ( path ) => path.test( url.pathname ) );
}

export function isClaudeFrameSiteUrl( url: URL ): boolean {
	return url.protocol === 'https:' && CLAUDE_FRAME_HOST.test( url.hostname ) && ! url.port && FRAME_SITE_PATH.test( url.pathname );
}

/** The artifact's site URL when `requestUrl` is the viewer navigating its frame to the artifact. */
export function claudeArtifactFrameEntry( requestUrl: string ): string | undefined {
	let url: URL;
	try {
		url = new URL( requestUrl );
	} catch {
		return undefined;
	}
	if ( ! isClaudeFrameSiteUrl( url ) ) return undefined;
	for ( const name of [ ...url.searchParams.keys() ] ) if ( FRAME_RUNTIME_PARAM.test( name ) ) url.searchParams.delete( name );
	url.hash = '';
	return url.href;
}

async function resolveClaudeArtifactEntry( shareUrl: string ): Promise< string > {
	const browser = await connectBrowser( {} );
	try {
		const context = await createSourceContext( browser, await desktopContextOptions( browser ), { sourceUrl: shareUrl } );
		const page = await context.newPage();
		let found: ( url: string ) => void = () => {};
		const frame = new Promise< string >( ( resolve ) => {
			found = resolve;
		} );
		await page.route( '**/*', async ( route ) => {
			const request = route.request();
			const entry = request.isNavigationRequest() ? claudeArtifactFrameEntry( request.url() ) : undefined;
			if ( entry ) {
				found( entry );
				await route.abort();
				return;
			}
			try {
				assertPublicHttpUrl( request.url() );
			} catch {
				await route.abort();
				return;
			}
			await route.fallback();
		} );
		const response = await page.goto( shareUrl, { waitUntil: 'domcontentloaded', timeout: VIEWER_LOAD_TIMEOUT_MS } );
		let stopped = false;
		const viewerOutcome = async (): Promise< Error > => {
			const deadline = Date.now() + FRAME_TIMEOUT_MS;
			while ( ! stopped && Date.now() < deadline ) {
				const [ title, text ] = await Promise.all( [
					page.title().catch( () => '' ),
					page.evaluate( () => document.body?.innerText ?? '' ).catch( () => '' ),
				] );
				// failure-class: operational
				if ( text.includes( PRIVATE_TEXT ) && title !== CHALLENGE_TITLE ) return new Error( PRIVATE_ARTIFACT_MESSAGE );
				await new Promise( ( resolve ) => setTimeout( resolve, POLL_MS ) );
			}
			const title = await page.title().catch( () => '' );
			if ( title === CHALLENGE_TITLE || ( response && response.status() === 403 ) ) {
				const reason = response ? rejectedNavigationReason( response.status(), await response.allHeaders().catch( () => ( {} ) ) ) : 'challenge page';
				// failure-class: operational
				return new Error( `claude.ai answered the artifact link with a security check (${ reason }), so the artifact could not be located. Try the import again later.` );
			}
			// failure-class: operational
			return new Error( `The Claude artifact viewer did not load the artifact within ${ FRAME_TIMEOUT_MS / 1000 } s.` );
		};
		const outcome = await Promise.race( [ frame, viewerOutcome() ] );
		stopped = true;
		if ( typeof outcome === 'string' ) return outcome;
		throw outcome; // failure-class: operational
	} finally {
		await browser.close().catch( () => {} );
	}
}

export const claudeArtifactEntry: PlatformEntryResolver = {
	claims: isClaudeArtifactShareUrl,
	resolve: resolveClaudeArtifactEntry,
};
