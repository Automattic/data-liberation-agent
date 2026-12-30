import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';
import { snapshotComponents } from './screenshot/component-states.js';
import { captureTriggeredDialogs } from './screenshot/interaction-capture.js';
import { readResolvedPage } from './site-includes.js';

// Every topic's button opens the one dialog; topics after the third rest hidden
// until the toggle is pressed. "Copy" opens nothing.
const fixture = ( topics: number ) => `<!doctype html><html><head><title>Example</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;font:16px sans-serif}main{padding:24px}#topics:not(.all) details:nth-of-type(n+4){display:none}</style></head><body><main>
<section><h1>Our work</h1><button id="open" onclick="ask(0)">Contact us</button></section>
<section><button id="more" aria-expanded="false" aria-controls="topics">Show all</button><div id="topics">${
	Array.from( { length: topics }, ( _, index ) => `<details><summary>Topic ${ index + 1 }</summary><p>About topic ${ index + 1 }.</p><button onclick="ask(${ index + 1 })">Request</button><p><button class="copy">Copy</button></p></details>` ).join( '' )
}</div></section></main>
<dialog id="request" aria-labelledby="title"><button id="close" aria-label="Close request">×</button><h2 id="title">Request</h2><select><option>Any</option>${ '<option>Topic</option>'.repeat( topics ) }</select></dialog>
<script>
const dialog=document.querySelector('#request'),topics=document.querySelector('#topics'),more=document.querySelector('#more');
let copies=0;for(const node of document.querySelectorAll('.copy'))node.onclick=()=>{copies++;};
function ask(index){document.querySelector('select').selectedIndex=index;dialog.showModal();}
document.querySelector('#close').onclick=()=>dialog.close();
more.onclick=()=>{const all=topics.classList.toggle('all');more.setAttribute('aria-expanded',all);more.textContent=all?'Show fewer':'Show all';};
</script></body></html>`;

// Component exploration owns the disclosures, so the baseline is part of the case (~10 seconds).
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'joins every button in a disclosure to a recorded dialog and leaves the page at rest', async ( { serve, newPage } ) => {
	const { origin } = await serve( ( _, response ) => response.setHeader( 'content-type', 'text/html' ).end( fixture( 9 ) ) );
	const page = await newPage( { viewport: { width: 1440, height: 900 } } );
	await page.goto( origin );
	const { skip } = await snapshotComponents( page );
	const resting = await page.content();
	const { states } = await captureTriggeredDialogs( page, origin, { skip, disclosedSkip: '' } );
	// A class the page itself toggled on and off leaves an empty attribute.
	expect( ( await page.content() ).replaceAll( ' class=""', '' ) ).toBe( resting );
	// A label that opened nothing is tried once, not once per disclosure.
	expect( await page.evaluate( 'copies' ) ).toBe( 1 );
	// A panel takes 8 triggers: ten buttons need two copies of the dialog, not ten.
	expect( states.filter( state => state.status === 'captured' ).map( state => [ state.trigger, ...state.sharedTriggers ?? [] ].map( trigger => trigger.label ) ) )
		.toEqual( [ [ 'Contact us', ...Array( 7 ).fill( 'Request' ) ], [ 'Request', 'Request' ] ] );
}, 60_000 );

// One public pipeline pass (~15 seconds).
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'exports buttons in disclosures that open the shared dialog', async ( { serve, newPage } ) => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const root = mkdtempSync( join( parent, 'disclosed-dialogs-' ) );
	const { server } = await serve( ( request, response ) => {
		if ( request.url !== '/' ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'content-type', 'text/html' ).end( fixture( 4 ) );
	} );
	const url = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/`;
	try {
		await captureWebsite( { url, outputDir: root, captureImages: false, trustedOrigins: [ url ], learnFluid: false }, {
			findAdapter: () => ( { id: 'disclosed-dialogs', detect: () => true, discover: async () => ( { urls: [ { url } ] } ) } ),
		} );
		const replay = await newPage( { viewport: { width: 1440, height: 900 } } );
		await replay.setContent( readResolvedPage( join( root, 'website' ), join( root, 'website/index.html' ) ) );
		const panels = replay.locator( '[data-blocks-engine-capture-dialog-panel]' );
		expect( await panels.count() ).toBe( 1 );
		const opens = async ( button: ReturnType< typeof replay.locator > ) => {
			await button.click();
			if ( ! await panels.isVisible() ) return false;
			await panels.locator( '[aria-label="Close request"]' ).click();
			return ! await panels.isVisible();
		};
		expect( await opens( replay.locator( '#open' ) ) ).toBe( true );
		await replay.evaluate( () => document.querySelector( '#topics' )!.classList.add( 'all' ) );
		for ( const topic of await replay.locator( '#topics details' ).all() ) {
			await topic.locator( 'summary' ).click();
			expect( await opens( topic.getByText( 'Request', { exact: true } ) ) ).toBe( true );
		}
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 120_000 );
