import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { createReferenceCollector, readFrozenObservation, type FidelityReference } from './reference.js';

// A hero image that eases from a larger scale to its rest pose over 14s is a
// finite animation with a deterministic end. Capture serializes that end
// (finishDocumentAnimations); the reference must freeze the same moment
// rather than wait out the clock and report the source as unsettled.
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'freezes a long finite animation at its end state instead of rejecting the source as unsettled', async ( { serve, newPage } ) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( join( process.cwd(), '.tmp-test/reference-finite-animation-' ) );
	const image = new PNG( { width: 600, height: 300 } );
	for ( let index = 0; index < image.data.length; index += 4 ) image.data.set( [ 160, 160, 160, 255 ], index );
	const png = PNG.sync.write( image );
	const html = '<!doctype html><html><head><title>Finite zoom</title><style>body{margin:0}.hero{display:block;width:600px;height:300px;transform:scale(1.5);animation:zoom 14s ease-out forwards}@keyframes zoom{to{transform:scale(1)}}</style></head><body><main><img class="hero" src="/hero.png" alt="Placeholder"><h1>Heading</h1><p>Placeholder text.</p></main></body></html>';
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/hero.png' ) { response.setHeader( 'Content-Type', 'image/png' ); response.end( png ); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( html );
	} );
	const url = `${ origin }/`;
	try {
		const page = await newPage();
		const collector = createReferenceCollector( root, url, [ url ] );
		await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
		const receipt = join( root, 'receipt.json' );
		writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
		const entry = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries[ 0 ];
		expect( entry.readiness.reasons ).toEqual( [] );
		expect( entry.readiness.ready ).toBe( true );
		// The frozen viewport shows the end pose capture serialized: at scale(1)
		// the 600px image stops short of x=620, which the zoomed-in image covers.
		const { png: frozen } = readFrozenObservation( root, entry );
		const raster = PNG.sync.read( frozen );
		const pixel = ( x: number, y: number ) => raster.data[ ( y * raster.width + x ) * 4 ];
		expect( pixel( 300, 150 ) ).toBe( 160 );
		expect( pixel( 620, 150 ) ).toBe( 255 );
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 120_000 );
