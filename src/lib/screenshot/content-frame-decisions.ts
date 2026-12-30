// src/lib/screenshot/content-frame-decisions.ts
//
// Source-hosted content frames (#2414). A saved page whose main visible
// content is still an <iframe> served by the source looks complete in the
// copy only while the source keeps serving that frame: the owner's content is
// not in the portable site. Capture reports it as one `omitted_unit` page
// finding (`source_hosted_content_frame`) per saved profile document.
//
// Rules, all from facts capture already has (no platform names):
// - Main content: the frame covers at least CONTENT_FRAME_VIEWPORT_SHARE of the
//   initial viewport (the frame's document-coordinate box intersected with
//   0..width x 0..height of the capture viewport).
// - Source-hosted: the frame's loaded document URL or its authored `src` has
//   the page's origin, or the same registrable domain (`first-party.ts`). An IP
//   host must match exactly. `src` counts because a source URL that redirects
//   to the platform's own content host (Canva Code codelets) is still served by
//   the source; a third-party embed (YouTube, maps) matches neither.
// - Retained: the frame is still an <iframe>/<frame> in the saved HTML, matched
//   by its stamped node id, else by its `src`. An inlined frame is no loss.
// At most one finding per document: the largest qualifying frame.

import { load } from 'cheerio';
import { registrableDomain } from './first-party.js';
import { NODE_ID_ATTRIBUTE } from './box-tree.js';

/** Least share of the initial viewport a frame covers to count as the page's main content. */
export const CONTENT_FRAME_VIEWPORT_SHARE = 0.75;

export interface ContentFrameFact {
	/** The frame's loaded document URL, after redirects. */
	documentUrl: string;
	/** The frame element's resolved `src`, when it has one. */
	src?: string;
	/** The capture node id stamped on the frame element. */
	nodeId?: string;
	/** Document-coordinate box of the frame element. */
	rect: { x: number; y: number; width: number; height: number };
	visible: boolean;
}

export interface SourceHostedContentFrame {
	host: string;
	documentUrl: string;
	/** Share of the initial viewport the frame covers, 0..1. */
	share: number;
}

const isIpHost = ( host: string ): boolean => /^\d{1,3}(?:\.\d{1,3}){3}$/.test( host ) || host.includes( ':' );

function parse( url: string | undefined ): URL | undefined {
	if ( ! url ) return undefined;
	try {
		const parsed = new URL( url );
		return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** True when `url` is the page's origin or the same registrable domain. */
export function isSourceHostedUrl( url: string | undefined, pageUrl: string ): boolean {
	const frame = parse( url );
	const page = parse( pageUrl );
	if ( ! frame || ! page ) return false;
	if ( frame.origin === page.origin ) return true;
	if ( isIpHost( frame.hostname ) || isIpHost( page.hostname ) ) return frame.hostname === page.hostname;
	return registrableDomain( frame.hostname ) === registrableDomain( page.hostname );
}

/** Share of the 0..width x 0..height viewport the rect covers. */
export function viewportShare( rect: ContentFrameFact['rect'], viewport: { width: number; height: number } ): number {
	if ( viewport.width <= 0 || viewport.height <= 0 ) return 0;
	const width = Math.max( 0, Math.min( rect.x + rect.width, viewport.width ) - Math.max( rect.x, 0 ) );
	const height = Math.max( 0, Math.min( rect.y + rect.height, viewport.height ) - Math.max( rect.y, 0 ) );
	return ( width * height ) / ( viewport.width * viewport.height );
}

function retained( savedHtml: string, frame: ContentFrameFact ): boolean {
	const $ = load( savedHtml );
	const frames = $( 'iframe, frame' ).toArray();
	if ( frame.nodeId && frames.some( element => $( element ).attr( NODE_ID_ATTRIBUTE ) === frame.nodeId ) ) return true;
	if ( ! frame.src ) return false;
	return frames.some( element => {
		const src = $( element ).attr( 'src' );
		if ( ! src ) return false;
		try {
			return new URL( src, frame.src ).href === frame.src;
		} catch {
			return false;
		}
	} );
}

/** The page's retained source-hosted main-content frame, if any. */
export function sourceHostedContentFrame( input: {
	pageUrl: string;
	viewport: { width: number; height: number };
	frames: ReadonlyArray< ContentFrameFact >;
	savedHtml: string;
} ): SourceHostedContentFrame | undefined {
	let best: SourceHostedContentFrame | undefined;
	for ( const frame of input.frames ) {
		if ( ! frame.visible ) continue;
		const share = viewportShare( frame.rect, input.viewport );
		if ( share < CONTENT_FRAME_VIEWPORT_SHARE || ( best && share <= best.share ) ) continue;
		if ( ! isSourceHostedUrl( frame.documentUrl, input.pageUrl ) && ! isSourceHostedUrl( frame.src, input.pageUrl ) ) continue;
		if ( ! retained( input.savedHtml, frame ) ) continue;
		const documentUrl = parse( frame.documentUrl ) ? frame.documentUrl : frame.src ?? frame.documentUrl;
		best = { host: parse( documentUrl )?.host ?? documentUrl, documentUrl, share };
	}
	return best;
}

/** Plain-language finding message. */
export function sourceHostedContentFrameMessage( frame: SourceHostedContentFrame ): string {
	return `The page's main content is a frame served by ${ frame.host }, covering ${ Math.round( frame.share * 100 ) }% of the page's visible area; capture kept the frame instead of its content, so that content is not part of the portable site.`;
}
