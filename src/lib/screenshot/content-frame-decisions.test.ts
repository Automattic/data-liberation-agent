import { describe, expect, it } from 'vitest';
import { isSourceHostedUrl, sourceHostedContentFrame, viewportShare, type ContentFrameFact } from './content-frame-decisions.js';

const page = 'https://owner.my.builder.site/home';
const viewport = { width: 1000, height: 800 };
const frame = ( over: Partial< ContentFrameFact > = {} ): ContentFrameFact => ( {
	documentUrl: 'https://owner.my.builder.site/embed/content.html', src: 'https://owner.my.builder.site/embed/content.html',
	nodeId: 'n9', rect: { x: 0, y: 0, width: 1000, height: 5000 }, visible: true, ...over,
} );
const saved = '<html><body><iframe data-blocks-engine-node-id="n9" src="/embed/content.html"></iframe></body></html>';

describe( 'source-hosted content frames', () => {
	it.each( [
		[ 'same origin', 'https://owner.my.builder.site/x', true ],
		[ 'sibling subdomain', 'https://cdn.builder.site/x', true ],
		[ 'third-party embed', 'https://www.youtube.com/embed/abc', false ],
		[ 'maps embed', 'https://www.google.com/maps/embed?pb=1', false ],
		[ 'about:blank', 'about:blank', false ],
	] )( '%s', ( _name, url, expected ) => {
		expect( isSourceHostedUrl( url, page ) ).toBe( expected );
	} );

	it( 'requires an exact host for IP pages', () => {
		expect( isSourceHostedUrl( 'http://10.0.0.1:81/', 'http://10.0.0.1:80/' ) ).toBe( true );
		expect( isSourceHostedUrl( 'http://10.9.0.1/', 'http://10.0.0.1/' ) ).toBe( false );
		expect( isSourceHostedUrl( 'http://localhost:81/', 'http://127.0.0.1:80/' ) ).toBe( false );
	} );

	it( 'measures the share of the initial viewport', () => {
		expect( viewportShare( { x: 0, y: 0, width: 1000, height: 5000 }, viewport ) ).toBe( 1 );
		expect( viewportShare( { x: 0, y: 400, width: 1000, height: 5000 }, viewport ) ).toBe( 0.5 );
	} );

	it( 'reports a retained source-hosted frame covering most of the viewport', () => {
		expect( sourceHostedContentFrame( { pageUrl: page, viewport, frames: [ frame() ], savedHtml: saved } ) )
			.toEqual( { host: 'owner.my.builder.site', documentUrl: frame().documentUrl, share: 1 } );
	} );

	it( 'counts a source src that redirected to the platform content host', () => {
		const redirected = frame( { documentUrl: 'https://abc.platformcode.com/codelet/t/' } );
		expect( sourceHostedContentFrame( { pageUrl: page, viewport, frames: [ redirected ], savedHtml: saved } )?.host ).toBe( 'abc.platformcode.com' );
	} );

	it.each( [
		[ 'third-party frame', frame( { documentUrl: 'https://www.youtube.com/embed/a', src: 'https://www.youtube.com/embed/a' } ), saved ],
		[ 'small frame', frame( { rect: { x: 0, y: 300, width: 1000, height: 400 } } ), saved ],
		[ 'hidden frame', frame( { visible: false } ), saved ],
		[ 'inlined frame', frame(), '<html><body><div data-blocks-engine-node-id="n9"><h1>Inlined</h1></div></body></html>' ],
	] )( 'ignores a %s', ( _name, fact, html ) => {
		expect( sourceHostedContentFrame( { pageUrl: page, viewport, frames: [ fact ], savedHtml: html } ) ).toBeUndefined();
	} );

	it( 'matches a retained frame by src when the node id is gone', () => {
		expect( sourceHostedContentFrame( { pageUrl: page, viewport, frames: [ frame( { nodeId: undefined } ) ], savedHtml: '<iframe src="https://owner.my.builder.site/embed/content.html"></iframe>' } ) ).toBeDefined();
	} );
} );
