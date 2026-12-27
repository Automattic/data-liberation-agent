import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureWebsite } from '../../index.js';
import { checkFidelity } from './check.js';
import type { FidelityReference } from './reference.js';
import { releaseScriptedFocus } from './scripted-focus.js';

const skip = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );

it.skipIf( skip )( 'releases focus a script set and keeps an autofocus field focused', async ( { newPage } ) => {
	const page = await newPage();
	const focused = () => page.evaluate( () => document.activeElement?.id );
	await page.setContent( '<h1 id="title" tabindex="-1">Comments</h1><script>document.getElementById("title").focus()</script>' );
	expect( await focused() ).toBe( 'title' );
	await releaseScriptedFocus( page );
	expect( await focused() ).toBe( '' );
	await page.setContent( '<input id="search" autofocus><script>document.getElementById("search").focus()</script>' );
	await releaseScriptedFocus( page );
	expect( await focused() ).toBe( 'search' );
} );

it.skipIf( skip )( 'releases focus a script set inside an embedded page', async ( { newPage } ) => {
	const page = await newPage();
	await page.route( /embed\.test/, route => route.fulfill( { contentType: 'text/html', body: '<h1 id="title" tabindex="-1">Comments</h1><script>document.getElementById("title").focus()</script>' } ) );
	await page.setContent( '<iframe src="https://embed.test/"></iframe>', { waitUntil: 'load' } );
	const ringed = () => page.frames()[ 1 ]!.evaluate( () => document.querySelector( '#title' )!.matches( ':focus-visible' ) );
	expect( await ringed() ).toBe( true );
	await releaseScriptedFocus( page );
	expect( await ringed() ).toBe( false );
} );

for ( const [ when, again ] of [
	[ 'on load', '' ],
	[ 'again after it lost focus', "title.addEventListener('blur',()=>setTimeout(()=>title.focus(),50),{once:true});" ],
] ) it.skipIf( skip )( `scores a page whose script focuses its heading ${ when }`, async ( { serve } ) => {
	const { origin } = await serve( ( request, response ) => {
		if ( request.url !== '/' ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'content-type', 'text/html' );
		response.end( `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>Focus</title><style>
			body{margin:0}main{padding:40px}h1{font-size:60px}h1:focus-visible{outline:24px solid #c01040}</style></head><body><main>
			<h1 id="title" tabindex="-1">Blog comments</h1><p>Static content.</p></main>
			<script>const title=document.getElementById('title');${ again }title.focus()</script></body></html>` );
	} );
	const url = `${ origin }/`;
	const directory = mkdtempSync( join( tmpdir(), 'scripted-focus-' ) );
	try {
		await captureWebsite( { url, outputDir: directory, captureImages: false, trustedOrigins: [ url ], learnFluid: false, referenceSample: 1 }, {
			findAdapter: () => ( { id: 'neutral-focus', detect: () => true, discover: async () => ( { urls: [ { url } ] } ) } ),
		} );
		const report = await checkFidelity( { directory, settleMs: 0 } );
		const { entries } = JSON.parse( readFileSync( join( directory, 'fidelity-reference.json' ), 'utf8' ) ) as FidelityReference;
		expect( entries.flatMap( entry => entry.readiness.reasons ) ).toEqual( [] );
		expect( report.scores.flatMap( score => score.failures ) ).toEqual( [] );
		expect( report.pass ).toBe( true );
	} finally {
		rmSync( directory, { recursive: true, force: true } );
	}
}, 240_000 );
