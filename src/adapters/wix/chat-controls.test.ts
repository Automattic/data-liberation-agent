import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { expect, it } from 'vitest';
import { it as browserTest } from '../../../test/browser.js';
import { createReferenceCollector, type FidelityReference } from '../../lib/fidelity/reference.js';
import { applySourceCleanup, cleanupPolicy, sweepSourceCleanup } from '../../lib/source-cleanup.js';
import { capture } from './capture.js';

const chat = '<li><a id="dynamicAction-BAR-0" aria-label="Support" data-quick-action="action" data-aid="chat" role="button" tabindex="0">Support</a></li>';
const fixture = ( entry = '', open = false ) => `<!doctype html><style>
	#menu { display: grid; gap: 8px; width: 140px; margin: 0; padding: 0; list-style: none }
	#menu[hidden] { display: none }
	#menu li { height: 32px }
</style><h1>Example</h1><button id="toggle" aria-controls="menu" aria-expanded="${ open }">Quick actions</button><ul id="menu"${ open ? '' : ' hidden' }>
	${ entry }<li><a id="phone" href="tel:+15550101000" data-quick-action="action" data-aid="phone">Call</a></li>
	<li><a id="messenger" href="https://messenger.example/contact" data-quick-action="action" data-aid="chat">Message us</a></li>
</ul>`;

it( 'canonicalizes opened and closed snapshots without changing the no-chat document or its messenger link', () => {
	const canonicalize = capture.canonicalizeHtml!;
	for ( const open of [ false, true ] ) {
		expect( canonicalize( fixture( chat, open ) ) ).toBe( fixture( '', open ) );
		expect( canonicalize( fixture( '', open ) ) ).toBe( fixture( '', open ) );
	}
} );

browserTest( 'reflows quick actions when chat mounts on opening without changing the remaining links', async ( { newPage } ) => {
	const page = await newPage();
	await page.setViewportSize( { width: 390, height: 768 } );
	const menu = page.locator( '#menu' );
	const entries = menu.locator( 'li' );
	const boxes = () => Promise.all( [ menu, page.locator( '#phone' ), page.locator( '#messenger' ) ].map( element => element.boundingBox() ) );
	await page.setContent( fixture( '', true ) );
	const expected = await boxes();

	await page.setContent( fixture( chat ) );
	await applySourceCleanup( page, cleanupPolicy( capture.cleanupRules ) );
	expect( await entries.count() ).toBe( 2 );
	expect( await menu.isVisible() ).toBe( false );
	await page.locator( '#toggle' ).evaluate( ( button, entry ) => {
		button.addEventListener( 'click', () => {
			const menu = document.getElementById( 'menu' )!;
			menu.insertAdjacentHTML( 'afterbegin', entry );
			menu.hidden = false;
			button.setAttribute( 'aria-expanded', 'true' );
		}, { once: true } );
	}, chat );
	await page.locator( '#toggle' ).click();
	await sweepSourceCleanup( page );
	// A remount can be hidden rather than detached to avoid fighting the viewer.
	expect( await menu.locator( 'li:visible' ).count() ).toBe( 2 );
	expect( await boxes() ).toEqual( expected );
	const $ = load( capture.canonicalizeHtml!( await page.content() ) );
	expect( $( '#menu li' ).length ).toBe( 2 );
	expect( await page.locator( '#phone' ).getAttribute( 'href' ) ).toBe( 'tel:+15550101000' );
	expect( await page.locator( '#messenger' ).getAttribute( 'href' ) ).toBe( 'https://messenger.example/contact' );
} );

browserTest( 'omits the closed chat row from the frozen phone reference', async ( { serve, newPage } ) => {
	const { origin } = await serve( ( _request, response ) => {
		response.writeHead( 200, { 'content-type': 'text/html' } );
		response.end( fixture( chat ) );
	} );
	const url = `${ origin }/`;
	mkdirSync( '.tmp-test', { recursive: true } );
	const directory = mkdtempSync( join( process.cwd(), '.tmp-test/wix-chat-reference-' ) );
	try {
		const collector = createReferenceCollector( directory, url, [ url ], { cleanupPolicy: cleanupPolicy( capture.cleanupRules ) } );
		await collector.observe( await newPage(), url, 'mobile', [], { isMobile: true, hasTouch: true }, { id: 'mobile', width: 390, height: 768, referenceWidths: [ 390 ] } );
		const receipt = join( directory, 'receipt.json' );
		writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
		const { entries: [ entry ] } = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
		expect( entry.readiness.ready, entry.readiness.reasons.join( ', ' ) ).toBe( true );
		const $ = load( readFileSync( join( directory, entry.document!.path ), 'utf8' ) );
		expect( $( '#menu li a' ).map( ( _index, link ) => $( link ).attr( 'href' ) ).get() ).toEqual( [ 'tel:+15550101000', 'https://messenger.example/contact' ] );
		expect( $( '#menu li' ).length ).toBe( 2 );
	} finally {
		rmSync( directory, { recursive: true, force: true } );
	}
}, 30_000 );

it( 'removes the floating chat window by each address its frame can have, and nothing else in the pinned layer', () => {
	const pinned = ( frame: string ) => `<!doctype html><div id="pinnedBottomRight"><div id="comp-a-pinned-layer">${ frame }</div><div id="comp-b-pinned-layer"><a href="#top">Top</a></div></div>`;
	const without = '<!doctype html><div id="pinnedBottomRight"><div id="comp-b-pinned-layer"><a href="#top">Top</a></div></div>';
	for ( const frame of [
		'<iframe title="Support" src="https://engage.wixapps.net/chat-widget-server/renderChatWidget/index?pageId=masterPage&compId=comp-a"></iframe>',
		'<iframe title="Support" src="https://www.wix.com/_partials/wix-chat-widget/?instance=synthetic"></iframe>',
		'<iframe title="Wix Chat"></iframe>',
	] ) expect( capture.canonicalizeHtml!( pinned( frame ) ) ).toBe( without );
	const other = pinned( '<iframe title="Live chat" src="https://chat.example/widget"></iframe>' );
	expect( capture.canonicalizeHtml!( other ) ).toBe( other );
} );
