import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import type { findAdapter as FindAdapter } from '../../adapters/index.js';
import { runReferenceStage } from './reference-stage.js';
import { createReferenceCollector, type FidelityReference } from './reference.js';

// One reference cell, no capture pipeline (~8s, 5 of them waiting for the frame that stays empty).
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'freezes a declared content frame as its live content, and leaves one it cannot read as a frame', async ( { serve, newPage } ) => {
	const { origin } = await serve( ( request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( request.url === '/form' ? '<!doctype html><label>Email <input type="text"></label><textarea></textarea>'
			: request.url === '/empty' ? '<!doctype html><div id="root"></div>'
				: '<!doctype html><h1>Contact</h1><iframe data-owned src="/form"></iframe><iframe data-owned src="/empty"></iframe><iframe src="/form"></iframe>' );
	} );
	const url = `${ origin }/`;
	mkdirSync( '.tmp-test', { recursive: true } );
	const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-frames-' ) );
	try {
		const collector = createReferenceCollector( directory, url, [ url ], { defer: true, adapterId: 'neutral-frame', trustedOrigins: [ origin ] } );
		await collector.observe( await newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
		const receipt = join( directory, 'capture-receipt.json' );
		writeFileSync( receipt, JSON.stringify( { source: { url }, routes: [] } ) );
		collector.finalize( receipt );
		const adapter = { id: 'neutral-frame', liberation: { contentFrameSelectors: [ 'iframe[data-owned]' ] } } as unknown as NonNullable< ReturnType< typeof FindAdapter > >;
		await runReferenceStage( directory, { findAdapter: () => adapter } );

		const [ entry ] = ( JSON.parse( readFileSync( join( directory, 'fidelity-reference.json' ), 'utf8' ) ) as FidelityReference ).entries;
		const $ = load( readFileSync( join( directory, entry!.document!.path ), 'utf8' ) );
		expect( $( 'input[type="text"], textarea' ) ).toHaveLength( 2 );
		expect( $( 'iframe' ).toArray().map( frame => $( frame ).attr( 'src' ) ) ).toEqual( [ '/empty', '/form' ] );
		expect( $( '[data-blocks-engine-node-id]' ) ).toHaveLength( 0 );
		expect( entry!.readiness ).toMatchObject( { ready: true, diagnostics: [ expect.stringMatching( /^content_frame_unproven: .*no rendered document/ ) ] } );
	} finally {
		rmSync( directory, { recursive: true, force: true } );
	}
}, 60_000 );
