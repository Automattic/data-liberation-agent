import { isSignInGateRender } from '../access-gate.js';
import { describe, it, expect } from 'vitest';
import {
	isAbsentDocumentError,
	isAbsentDocumentRender,
	isEmptyDocumentRender,
	isHtmlFragment,
	nonHtmlDocumentError,
} from './absent-document.js';

/** The exact shape captured from https://mint-brand-vote.base44.app/Favorites and
 * /SellerProfile: HTTP 200, a generic fallback template rendered by the client
 * router, parameterized only by the requested route's own name. */
function base44NotFound( routeName: string ): string {
	return `<!DOCTYPE html><html lang="en"><head><title>${ routeName } | LogoMint</title></head>
<body>
<div id="root"><div class="min-h-screen flex items-center justify-center p-6 bg-slate-50"><div class="max-w-md w-full"><div class="text-center space-y-6"><div class="space-y-2"><h1 class="text-7xl font-light text-slate-300">404</h1></div><div class="space-y-3"><h2 class="text-2xl font-medium text-slate-800">Page Not Found</h2><p class="text-slate-600 leading-relaxed">The page <span class="font-medium text-slate-700">"${ routeName }"</span> could not be found in this application.</p></div><div class="pt-6"><button>Go Home</button></div></div></div></div></div>
</body></html>`;
}

describe( 'isAbsentDocumentRender', () => {
	it( 'recognizes the real base44 client-routed not-found screen (HTTP 200, rendered in JS)', () => {
		expect( isAbsentDocumentRender( base44NotFound( 'Favorites' ) ) ).toBe( true );
		expect( isAbsentDocumentRender( base44NotFound( 'SellerProfile' ) ) ).toBe( true );
	} );

	it( 'recognizes a bare 410 heading the same way, matching the HTTP-layer status set', () => {
		expect(
			isAbsentDocumentRender(
				'<html><body><h1>410</h1><p>This resource is gone.</p></body></html>'
			)
		).toBe( true );
	} );

	it( 'does not flag a real page whose heading merely contains the digits, not just them', () => {
		// "Room 404", "404 Handbook" -- the number is part of a larger heading,
		// not the whole of it.
		expect(
			isAbsentDocumentRender( '<html><body><h1>Room 404</h1><p>Check-in at 3pm.</p></body></html>' )
		).toBe( false );
		expect(
			isAbsentDocumentRender(
				'<html><body><h1>404 Handbook</h1><p>A field guide to HTTP status codes, ' +
					'their history, and how servers use them in practice every day.</p></body></html>'
			)
		).toBe( false );
	} );

	it( 'does not flag a real page that mentions 404 in prose but not as a whole heading', () => {
		expect(
			isAbsentDocumentRender(
				'<html><body><h1>Troubleshooting guide</h1><p>If you see a 404, check the URL and try again. ' +
					'Contact support if the problem persists after reloading the page.</p></body></html>'
			)
		).toBe( false );
	} );

	it( 'does not flag a genuinely minimal real page that has no absent-document heading', () => {
		// The real "Access Denied" / "Sign in to vote" empty states captured from
		// the same base44 app: short, but never headed with just "404"/"410".
		expect(
			isAbsentDocumentRender( '<html><body><h1>Access Denied</h1></body></html>' )
		).toBe( false );
		expect(
			isAbsentDocumentRender( '<html><body><h2>Sign in to Vote</h2></body></html>' )
		).toBe( false );
	} );

	it( 'does not flag a long real page merely because a heading somewhere says 404', () => {
		const paragraph = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat( 12 );
		expect(
			isAbsentDocumentRender(
				`<html><body><h1>404</h1><p>${ paragraph }</p></body></html>`
			)
		).toBe( false );
	} );

	it( 'does not flag an empty document', () => {
		expect( isAbsentDocumentRender( '<html><body></body></html>' ) ).toBe( false );
	} );
} );

describe( 'isEmptyDocumentRender', () => {
	it( 'calls a body with nothing in it empty', () => {
		expect(
			isEmptyDocumentRender( '<!DOCTYPE html><html><head></head><body></body></html>' )
		).toBe( true );
	} );

	it( 'calls a body with only whitespace, script and style empty', () => {
		expect(
			isEmptyDocumentRender(
				'<!DOCTYPE html><html><head><title>t</title></head><body>\n  \t ' +
					'<script>console.log("boot");</script><style>body{margin:0}</style>' +
					'<noscript>enable js</noscript><template><p>never rendered</p></template>' +
					'</body></html>'
			)
		).toBe( true );
	} );

	it.each( [ 'img', 'iframe', 'svg' ] )(
		'does not call a text-free body with an <%s> empty',
		( tag ) => {
			expect(
				isEmptyDocumentRender( `<html><body><${ tag } src="/x"></${ tag }></body></html>` )
			).toBe( false );
		}
	);

	it( 'does not call a body with text empty', () => {
		expect(
			isEmptyDocumentRender( '<html><body><p>Hello there.</p></body></html>' )
		).toBe( false );
	} );
} );

describe( 'nonHtmlDocumentError', () => {
	it( 'treats a non-HTML response as an absent page, like a 404', () => {
		const error = nonHtmlDocumentError( 'text/markdown; charset=utf-8' );
		expect( error ).toBe( 'Not an HTML document (text/markdown)' );
		expect( isAbsentDocumentError( error! ) ).toBe( true );
		expect( nonHtmlDocumentError( 'application/pdf' ) ).toBeDefined();
	} );

	it( 'accepts HTML and responses without a declared type', () => {
		expect( nonHtmlDocumentError( 'text/html; charset=utf-8' ) ).toBeUndefined();
		expect( nonHtmlDocumentError( 'application/xhtml+xml' ) ).toBeUndefined();
		expect( nonHtmlDocumentError( undefined ) ).toBeUndefined();
	} );

	it( 'sniffs a body with no declared type: markup is a page, file text is not (#2598)', () => {
		for ( const body of [ '<!doctype html><title>x</title>', '\n  <html>', '<meta charset="utf-8"><p>Hand-made page', '<!-- note --><body>', '﻿<p>x' ] ) {
			expect( nonHtmlDocumentError( undefined, body ) ).toBeUndefined();
			expect( nonHtmlDocumentError( '', new TextEncoder().encode( body ) ) ).toBeUndefined();
		}
		for ( const body of [ '<?php\n// sends the named file\n', '\\documentclass{article}', '%PDF-1.4', 'plain text notes' ] ) {
			expect( nonHtmlDocumentError( undefined, body ) ).toBe( 'Not an HTML document (no content type)' );
		}
		// An empty body proves nothing either way.
		expect( nonHtmlDocumentError( undefined, '' ) ).toBeUndefined();
		expect( nonHtmlDocumentError( 'unknown/unknown', '<?xml version="1.0"?><rss/>' ) ).toBe( 'Not an HTML document (no content type)' );
	} );
} );

describe( 'isHtmlFragment', () => {
	it( 'finds a response that is only a piece of a page', () => {
		for ( const body of [ '\n\n<div class="drawer"><h1>Your basket</h1><a href="/">Go on</a></div>', '<ul><li>One</li></ul><script>ready()</script>', '<header><h2>Results</h2></header>' ] ) {
			expect( isHtmlFragment( 'text/html; charset=utf-8', body ) ).toBe( true );
			expect( isHtmlFragment( 'text/html', new TextEncoder().encode( body ) ) ).toBe( true );
		}
	} );

	it( 'keeps every page that declares something of a document, however sparse', () => {
		for ( const body of [ '<!doctype html><p>Hi', '<html><p>Hi</html>', '<title>Hi</title><p>Hi', '<body><p>Hi', '<meta charset="utf-8"><p>Hi', '<link rel="stylesheet" href="a.css"><p>Hi', '<style>p{}</style><p>Hi', '<nav><a href="/">Home</a></nav><p>Hi' ] ) {
			expect( isHtmlFragment( 'text/html', body ) ).toBe( false );
		}
		// No markup, no body or no HTML type proves nothing.
		for ( const [ type, body ] of [ [ 'text/html', '' ], [ 'text/html', 'plain words' ], [ undefined, '<p>Hi' ] ] as const ) expect( isHtmlFragment( type, body ) ).toBe( false );
	} );
} );

describe( 'isSignInGateRender', () => {
	const entry = 'https://app.example/artifact/abc';
	const form = '<form><label>Password <input type="password"></label><button>Sign in</button></form>';
	it.each( [
		[ `<main><h1>Sign in</h1>${ form }</main>`, true, true ],
		[ `<main><h1>Sign in</h1>${ form }</main>`, false, false ],
		[ `<header>${ form }</header><main><h1>Welcome</h1></main>`, true, false ],
		[ `<main><p>Published content</p>${ form }</main>`, true, false ],
		[ `<main><dialog>${ form }</dialog></main>`, true, false ],
	] )( 'detects password forms in %s with redirected=%s', ( html, redirected, expected ) => {
		expect( isSignInGateRender( html, entry, redirected ) ).toBe( expected );
	} );
	const prompt = ( link: string ) => `<html><body><div id="root"><h2>Sign in to view this page</h2><a href="${ link }">Sign in</a></div></body></html>`;
	const content = '<main><h1>Field notes</h1><p>Real paragraphs of published content.</p><p>More of it.</p></main>';
	it.each( [
		[ 'a thin prompt linking to sign-in with its own path as return target (#2513)', prompt( '/login?returnTo=%2Fartifact%2Fabc%3Fask%3Dreturn' ), true ],
		[ 'a prompt beside an empty content root (an app frame slot)', '<html><body><main><div id="frame-slot"><div hidden></div></div></main><div id="err"><h2>Sign in to view this page</h2><a href="/login?returnTo=%2Fartifact%2Fabc">Sign in</a></div></body></html>', true ],
		[ 'an absolute same-origin return target', prompt( '/login?next=https%3A%2F%2Fapp.example%2Fartifact%2Fabc%2F' ), true ],
		[ 'real content beside a header sign-in link with a return parameter', `<html><body><header><a href="/login?returnTo=%2Fartifact%2Fabc">Log in</a></header>${ content }</body></html>`, false ],
		[ 'a thin page whose only return link is in its header', '<html><body><header><a href="/login?returnTo=%2Fartifact%2Fabc">Log in</a></header><h1>Coming soon</h1></body></html>', false ],
		[ 'a return target naming another path', prompt( '/login?returnTo=%2Fartifact%2Fother' ), false ],
		[ 'a cross-origin sign-in link', prompt( 'https://auth.example/login?returnTo=%2Fartifact%2Fabc' ), false ],
		[ 'a bare token parameter', prompt( '/login?ref=abc' ), false ],
	] )( '%s', ( _name, html, expected ) => {
		expect( isSignInGateRender( html, entry ) ).toBe( expected );
	} );
} );
