import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { assembleResponsiveCapture } from '../../lib/responsive-assembly.js';
import { bloggerAdapter } from './index.js';
import { prepareBloggerDocument } from './acquisition.js';
import { withoutPhoneRendition } from './phone-rendition.js';

const ORIGIN = 'https://journal.example.test';

describe( 'withoutPhoneRendition', () => {
	it( 'removes only the phone-rendition marker from own-blog links', () => {
		for ( const [ value, expected ] of [
			[ `${ ORIGIN }/?m=1`, `${ ORIGIN }/` ],
			[ `${ ORIGIN }/2026/08/one.html?m=1#comments`, `${ ORIGIN }/2026/08/one.html#comments` ],
			// Other parameters keep the desktop document's exact spelling.
			[ `${ ORIGIN }/search/label/Food?updated-max=2026-08-20T01:52:00-08:00&max-results=20&m=1`, `${ ORIGIN }/search/label/Food?updated-max=2026-08-20T01:52:00-08:00&max-results=20` ],
			[ '/p/about.html?m=1', '/p/about.html' ],
			[ `${ ORIGIN }/2026/08/one.html`, `${ ORIGIN }/2026/08/one.html` ],
			[ `${ ORIGIN }/?m=0`, `${ ORIGIN }/?m=0` ],
			[ `${ ORIGIN }/?mm=1`, `${ ORIGIN }/?mm=1` ],
			// Another site's own query is not Blogger's marker.
			[ 'https://other.example.test/?m=1', 'https://other.example.test/?m=1' ],
			[ '//other.example.test/?m=1', '//other.example.test/?m=1' ],
		] ) expect( withoutPhoneRendition( value, ORIGIN ) ).toBe( expected );
	} );
} );

/** The same Contempo template, as Blogger serves it to each identity. */
function served( phone: boolean ): string {
	const link = ( path: string ) => `${ ORIGIN }${ path }${ phone ? '?m=1' : '' }`;
	return `<!doctype html><html><head><meta content='blogger' name='generator'/><title>Journal</title></head><body class='version-1-3-3 variant-indie_light'>
	<div class='page'>
		${ phone ? "<div class='centered-top-placeholder'></div>" : '' }
		<header class='centered-top-container' role='banner'><div class='blog-name'><h1><a href='${ link( '/' ) }'>Journal</a></h1></div></header>
		${ phone ? '' : "<div class='centered-top-placeholder'></div>" }
		<main class='centered-bottom' id='main'><div class='main section' id='page_body'><div class='widget Blog' id='Blog1'>
			<article class='post-outer-container'><div class='post'>
				<h3 class='post-title'><a href='${ link( '/2026/08/one.html' ) }'>One</a></h3>
				<div class='snippet-thumbnail'><a href='${ link( '/2026/08/one.html' ) }'><img src='https://blogger.googleusercontent.com/img/one.jpg' alt=''></a></div>
				<div class='post-body entry-content' id='post-body-1'><p>Readable body</p></div>
				<span class='sharing-platform-button' data-url='${ link( '/2026/08/one.html' ) }'>Share</span>
				<a class='comment-link' href='${ link( '/2026/08/one.html' ) }#comments'>Post a Comment</a>
			</div></article>
		</div></div></main>
		<aside class='sidebar-container'><a href='${ link( '/search/label/Food' ) }'>Food</a>${ phone ? '' : "<div class='widget PopularPosts'><p>Popular this week</p></div>" }</aside>
	</div></body></html>`;
}

describe( 'Blogger phone rendition', () => {
	it( 'reconciles the desktop and phone documents into one tree', () => {
		// As served, every own-blog link of the phone document differs, so a
		// link wrapping shared media has no counterpart.
		const raw = { rawDesktopHtml: served( false ), rawMobileHtml: served( true ), portableDesktopHtml: served( false ), portableMobileHtml: served( true ) };
		expect( assembleResponsiveCapture( raw ).evidence ).toMatchObject( { variants: 2, outcome: 'dual-structural' } );
		const desktop = prepareBloggerDocument( served( false ), { url: `${ ORIGIN }/`, finalUrl: `${ ORIGIN }/`, variant: 'desktop' } )!.html;
		const phone = prepareBloggerDocument( served( true ), { url: `${ ORIGIN }/`, finalUrl: `${ ORIGIN }/?m=1`, variant: 'mobile' } )!.html;
		expect( phone ).not.toContain( 'm=1' );
		const assembled = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: phone, portableDesktopHtml: desktop, portableMobileHtml: phone } );
		expect( assembled.hasMobileDocument ).toBe( false );
		expect( assembled.evidence ).toMatchObject( { variants: 1 } );
	} );

	it( 'leaves the desktop document alone', () => {
		const html = served( false ).replace( "href='https://journal.example.test/'", "href='https://journal.example.test/?m=1'" );
		expect( prepareBloggerDocument( html, { url: `${ ORIGIN }/`, finalUrl: `${ ORIGIN }/`, variant: 'desktop' } )!.html ).toContain( `${ ORIGIN }/?m=1` );
	} );

	describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'live capture', () => {
		it( 'serializes the phone document with the links the desktop document uses', async ( { newPage } ) => {
			const page = await newPage();
			await page.route( `${ ORIGIN }/**`, route => route.fulfill( { contentType: 'text/html', body: served( new URL( route.request().url() ).search === '?m=1' ) } ) );
			await page.goto( `${ ORIGIN }/?m=1` );
			expect( ( await page.content() ).match( /m=1/g )?.length ).toBe( 6 );
			await bloggerAdapter.liberation!.beforeSerialize!( page, { url: page.url(), viewport: 'mobile' } );
			expect( await page.content() ).not.toContain( 'm=1' );
			expect( await page.locator( '.sharing-platform-button' ).getAttribute( 'data-url' ) ).toBe( `${ ORIGIN }/2026/08/one.html` );
			// Third-party links in the phone document keep their own query.
			await page.goto( `${ ORIGIN }/?m=1` );
			await page.evaluate( () => document.body.insertAdjacentHTML( 'beforeend', "<a id='x' href='https://other.example.test/?m=1'>x</a>" ) );
			await bloggerAdapter.liberation!.beforeSerialize!( page, { url: page.url(), viewport: 'mobile' } );
			expect( await page.locator( '#x' ).getAttribute( 'href' ) ).toBe( 'https://other.example.test/?m=1' );
			expect( await page.locator( '.comment-link' ).getAttribute( 'href' ) ).toBe( `${ ORIGIN }/2026/08/one.html#comments` );
		}, 20_000 );
	} );
} );
