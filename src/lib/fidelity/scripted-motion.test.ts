import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureWebsite } from '../../index.js';
import { settleDocument } from '../screenshot/page-helpers.js';
import { checkFidelity } from './check.js';
import type { FidelityReference } from './reference.js';

// A script swings one element and turns another inside it, on every frame. The
// swing decays, and each load starts it at another angle, so no two loads show
// the same pose. None of it changes layout.
const swinging = ( load: number, frame = '' ) => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>Swing</title><style>
	body{margin:0}main{padding:40px}#swing{width:160px;height:160px;margin:0 auto 80px;transform-origin:50% 0;background:#145028}
	#card{width:120px;height:120px;background:#e8c21c}img{display:block;width:120px;height:120px}</style></head><body><main>
	<h1>Stable content</h1><p>Static content.</p>
	<div id="swing"><div id="card"><img alt="Mark" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120'%3E%3Crect width='120' height='120' fill='%2391212c'/%3E%3C/svg%3E"></div></div>
	</main><script>const swing=document.getElementById('swing'),card=document.getElementById('card');
	(function step(){const t=performance.now()/1000,a=Math.exp(-t/60);
	swing.style.transform='rotate('+(.5*a*Math.cos(3*t+${ load }))+'rad)';card.style.transform='rotateY('+(50*a*Math.sin(2*t+${ load }))+'deg)';${ frame }
	requestAnimationFrame(step)})()</script></body></html>`;

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'scores a page whose script moves an element inside another moving element', async ( { newPage, serve } ) => {
	for ( const [ frame, reason ] of [
		// Swinging past the page edge moves the scroll extents, not the layout.
		[ "swing.style.marginRight='0';", 'quiet' ],
		// Layout that really changes under the same moving ancestor still holds the window.
		[ "card.style.marginTop=40*Math.abs(Math.sin(t))+'px';", 'deadline' ],
	] as const ) {
		const page = await newPage();
		await page.setContent( swinging( 0, frame ) );
		expect( ( await settleDocument( page, 'layout', { quietMs: 300, timeoutMs: 8_000 } ) ).reason, frame ).toBe( reason );
	}

	let loads = 0;
	const { origin } = await serve( ( request, response ) => {
		if ( request.url !== '/' ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'content-type', 'text/html' );
		response.end( swinging( loads++ ) );
	} );
	const url = `${ origin }/`;
	const directory = mkdtempSync( join( tmpdir(), 'scripted-motion-' ) );
	try {
		await captureWebsite( { url, outputDir: directory, captureImages: false, trustedOrigins: [ url ], learnFluid: false, referenceSample: 1 }, {
			findAdapter: () => ( { id: 'neutral-motion', detect: () => true, discover: async () => ( { urls: [ { url } ] } ) } ),
		} );
		const report = await checkFidelity( { directory, settleMs: 0 } );
		const { entries } = JSON.parse( readFileSync( join( directory, 'fidelity-reference.json' ), 'utf8' ) ) as FidelityReference;
		expect( entries.map( entry => [ entry.viewport, entry.readiness.reasons ] ).sort() ).toEqual( [ [ 1440, [] ], [ 390, [] ], [ 768, [] ] ] );
		expect( report.scores.flatMap( score => score.failures ) ).toEqual( [] );
		expect( report.pass ).toBe( true );
	} finally {
		rmSync( directory, { recursive: true, force: true } );
	}
}, 240_000 );
