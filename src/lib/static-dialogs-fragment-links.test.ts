import * as cheerio from 'cheerio';
import { describe, expect } from 'vitest';
import { test as it } from '../../test/browser.js';
import { captureTriggeredDialogs, type CapturedDialogInteraction } from './screenshot/interaction-capture.js';
import { wireCapturedDialogs } from './static-dialogs.js';

const DIALOG = '<dialog id="request-dialog" aria-labelledby="request-title"><button class="close" type="button" aria-label="Close request">×</button><h2 id="request-title">Request</h2><p>Tell us more.</p></dialog>';
const BODY = '<header><nav><a class="jump" href="#work">Work</a><a class="cta" href="#request-dialog">Request a call</a></nav></header>'
	+ '<main><section id="work"><h1>Work</h1><button id="open-request" type="button">Contact us</button></section></main>'
	+ `<footer><a class="form" href="#request-dialog">Request form</a><a class="unseen" href="#other-dialog">Other</a></footer>${ DIALOG }`
	+ '<dialog id="other-dialog"><p>Never opened</p></dialog>';
const SCRIPT = `<script>
const dialog = document.querySelector( '#request-dialog' );
const open = event => { event.preventDefault(); dialog.showModal(); };
document.querySelectorAll( '#open-request,a[href="#request-dialog"]' ).forEach( opener => opener.addEventListener( 'click', open ) );
dialog.querySelector( '.close' ).addEventListener( 'click', () => dialog.close() );
</script>`;
const page = ( body: string ) => `<!doctype html><html><head><title>Example</title></head><body>${ body }</body></html>`;

const state = ( dialog: Partial< NonNullable< CapturedDialogInteraction[ 'dialog' ] > > = {} ): CapturedDialogInteraction => ( {
	status: 'captured',
	trigger: { selector: '#open-request', tag: 'button', id: 'open-request', label: 'Contact us', ariaHaspopup: '', dataBindings: {} },
	dialog: {
		selector: '#request-dialog', tag: 'dialog', id: 'request-dialog', role: 'dialog', ariaModal: false, presentation: 'modal',
		html: DIALOG, htmlBytes: Buffer.byteLength( DIALOG ), htmlTruncated: false, ...dialog,
	},
} );
const PANEL = '[data-blocks-engine-capture-dialog-panel]';
const TRIGGER = 'data-blocks-engine-capture-dialog-trigger';

describe( 'same-page links to a captured modal', () => {
	it( 'opens and closes the one captured panel from every link that names it', async ( { serve, newPage } ) => {
		const { origin } = await serve( ( _, response ) => response.setHeader( 'content-type', 'text/html' ).end( page( BODY + SCRIPT ) ) );
		const source = await newPage( { viewport: { width: 1440, height: 900 } } );
		await source.goto( origin );
		const { states } = await captureTriggeredDialogs( source, origin );
		expect( states.filter( item => item.status === 'captured' ).map( item => item.trigger.selector ) ).toEqual( [ '#open-request' ] );

		const html = wireCapturedDialogs( page( BODY ), states );
		expect( cheerio.load( html )( PANEL ) ).toHaveLength( 1 );
		const replay = await newPage( { viewport: { width: 1440, height: 900 } } );
		await replay.setContent( html );
		const panel = replay.locator( PANEL );
		for ( const opener of [ '#open-request', 'a.cta', 'a.form' ] ) {
			for ( const close of [ 'control', 'Escape' ] ) {
				await replay.locator( opener ).click();
				expect( await panel.isVisible(), `${ opener } opens` ).toBe( true );
				if ( close === 'control' ) await panel.locator( '.close' ).click();
				else await replay.keyboard.press( 'Escape' );
				expect( await panel.isVisible(), `${ close } closes after ${ opener }` ).toBe( false );
				expect( await replay.locator( opener ).evaluate( node => node === document.activeElement ), `${ close } returns focus to ${ opener }` ).toBe( true );
			}
		}
	} );

	it( 'leaves links to other elements and to a dialog never captured open unchanged', () => {
		const $ = cheerio.load( wireCapturedDialogs( page( BODY ), [ state() ] ) );
		expect( $( 'a.cta' ).attr( TRIGGER ) ).toBe( $( '#open-request' ).attr( TRIGGER ) );
		expect( $.html( $( 'a.jump' ) ) ).toBe( '<a class="jump" href="#work">Work</a>' );
		expect( $.html( $( 'a.unseen' ) ) ).toBe( '<a class="unseen" href="#other-dialog">Other</a>' );
	} );

	it.for( [
		[ 'a dropdown', { presentation: 'dropdown' as const } ],
		[ 'a panel resting in the page flow', { restingInline: true } ],
	] as const )( 'leaves a link to %s as an ordinary jump', ( [ , dialog ] ) => {
		const $ = cheerio.load( wireCapturedDialogs( page( BODY ), [ state( dialog ) ] ) );
		expect( $( '#open-request' ).attr( TRIGGER ) ).toBeTruthy();
		expect( $( 'a.cta' ).attr( TRIGGER ) ).toBeUndefined();
		expect( $( 'script[data-blocks-engine-capture-shared-panel-runtime]' ) ).toHaveLength( 0 );
	} );

	it( 'keeps a shared panel within the trigger count Blocks Engine adopts', () => {
		const links = '<a href="#request-dialog">Request</a>'.repeat( 12 );
		const $ = cheerio.load( wireCapturedDialogs( page( BODY + links ), [ state() ] ) );
		expect( $( `[${ TRIGGER }]` ) ).toHaveLength( 8 );
	} );
} );
