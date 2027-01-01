import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { checkFidelity } from './check.js';
import { createReferenceCollector } from './reference.js';
import { checkEmbeds } from './rendered-contract-checks.js';
import { scoreViewport, type LayoutObservation, type VisibleEmbed } from './score.js';

const observation = ( extra: Partial< LayoutObservation > = {} ): LayoutObservation => ( {
	viewport: 1440, title: 'Visit', textChars: 10, widestImage: null, images: [], docWidth: 1440, overflow: false,
	externalHosts: [], hashTargets: [], internalRoutes: [], dialogs: [], embeds: [], embedStandIns: [], ...extra,
} );
const frame = ( host: string | undefined, y = 1000, width = 1440, height = 450 ): VisibleEmbed => ( { x: 0, y, width, height, ...( host ? { host } : {} ) } );
const map = frame( 'maps.example.com' );

describe( 'checkEmbeds', () => {
	it.each( [
		[ 'a map the copy shows', [ map ], {}, undefined ],
		[ 'a map the copy shows further down', [ frame( 'maps.example.com', 1400 ) ], {}, undefined ],
		[ 'a map shown from another address', [ frame( 'other.example.net' ) ], {}, undefined ],
		[ 'a frame kept as a document of the copy', [ frame( undefined ) ], {}, undefined ],
		[ 'a blank box', [], {}, 'embed missing: source shows 1440x450 at (0,1000) from maps.example.com' ],
		[ 'a flat map', [ frame( 'maps.example.com', 1000, 1440, 150 ) ], {}, 'embed size differs' ],
		[ 'a note in its place', [], { embedStandIns: [ { ...map, kind: 'note' } ] }, undefined ],
		[ 'older evidence', undefined, {}, undefined ],
	] as Array< [ string, VisibleEmbed[] | undefined, Partial< LayoutObservation >, string | undefined ] > )( '%s', ( _label, embeds, copy, failure ) => {
		const { failures } = checkEmbeds( observation( { embeds: [ map ] } ), observation( { ...copy, embeds } ) );
		if ( failure ) expect( failures?.join() ).toContain( failure );
		else expect( failures ).toBeUndefined();
	} );

	it( 'counts frames, and does not let a player the source has too stand in for one', () => {
		const video = { x: 0, y: 200, width: 640, height: 360, kind: 'video' };
		const source = observation( { embeds: [ map, frame( 'video.example.com', 1500, 640, 360 ) ], embedStandIns: [ video ] } );
		expect( checkEmbeds( source, observation( { embeds: [ map ], embedStandIns: [ video ] } ) ).failures ).toEqual( [ expect.stringContaining( 'embed missing: source shows 640x360' ) ] );
	} );

	it( 'names a frame the capture had already lost', () => {
		const lost = checkEmbeds( observation(), observation(), observation( { embeds: [ map ] } ) );
		expect( lost.failures ).toEqual( [ 'captured embed missing: live page shows 1440x450 at (0,1000) from maps.example.com, the capture does not' ] );
		expect( checkEmbeds( observation( { embedStandIns: [ { ...map, kind: 'note' } ] } ), observation(), observation( { embeds: [ map ] } ) ).failures ).toBeUndefined();
	} );

	it( 'does not call a frame that stands for the source\'s own an external request', () => {
		const copy = observation( { embeds: [ frame( 'maps.example.com' ) ], embeddedFrames: [ 'maps.example.com' ], externalHosts: [ 'maps.example.com' ] } );
		const external = ( source: Partial< LayoutObservation > ) => scoreViewport( observation( source ), copy ).failures.filter( failure => /external host/.test( failure ) );
		expect( external( { embeds: [ frame( 'platform.example.net' ) ] } ) ).toEqual( [] );
		expect( external( {} ) ).toHaveLength( 1 );
	} );
} );

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'embeds in a frozen comparison', () => {
	it( 'reports a map that is blank in the import or the capture, only where the source shows it', { timeout: 120_000 }, async ( { serve, newPage } ) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'embeds-' ) );
		const { origin: provider } = await serve( ( _request, response ) => { response.setHeader( 'content-type', 'text/html' ); response.end( '<body>' ); } );
		const page = ( ...boxes: string[] ) => `<!doctype html><title>Visit</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}h1{font:20px Arial}.box{height:300px}iframe{display:block;border:0;width:100%;height:300px}@media(max-width:900px){.wide iframe{display:none}}</style><h1>Visit us</h1>${ boxes.map( box => `<div class="box wide">${ box }</div>` ).join( '' ) }`;
		const embed = `<iframe src="${ provider }/map"></iframe>`;
		// The live page shows two maps on wide screens, one behind a consent
		// choice (no address yet) and one hidden; the capture lost the second map.
		const waiting = `<iframe data-src="${ provider }/blocked"></iframe>`, hidden = `<iframe src="${ provider }/hidden" style="visibility:hidden"></iframe>`;
		const { origin: live } = await serve( ( _request, response ) => { response.setHeader( 'content-type', 'text/html' ); response.end( page( embed, embed, waiting, hidden ) ); } );
		const { origin: imported } = await serve( ( _request, response ) => { response.setHeader( 'content-type', 'text/html' ); response.end( page( '', '', '', '' ) ); } );
		try {
			const url = `${ live }/`;
			const collector = createReferenceCollector( directory, url, [ url ] );
			const tab = await newPage( { isMobile: false, hasTouch: false } );
			await collector.observe( tab, url, 'desktop', [], { isMobile: false, hasTouch: false } );
			mkdirSync( join( directory, 'website' ), { recursive: true } );
			writeFileSync( join( directory, 'website/index.html' ), page( embed, '', '', '' ) );
			const receipt = join( directory, 'capture-receipt.json' );
			writeFileSync( receipt, JSON.stringify( { source: { url }, websiteRoot: 'website', routes: [ { url, path: 'website/index.html' } ] } ) );
			collector.finalize( receipt );
			const report = await checkFidelity( { directory, stage: 'materialization', candidateUrl: imported, widths: [ 768, 1440 ], settleMs: 0 } );
			expect( report.pending ).toEqual( [] );
			const failures = ( width: number ) => report.scores.filter( score => score.viewport === width ).flatMap( score => score.failures.filter( failure => /embed/.test( failure ) ) );
			expect( failures( 768 ) ).toEqual( [] );
			expect( failures( 1440 ) ).toEqual( [ expect.stringMatching( /^embed missing: source shows 1440x300/ ), expect.stringMatching( /^captured embed missing: live page shows 1440x300/ ) ] );
		} finally { rmSync( directory, { recursive: true, force: true } ); }
	} );
} );
