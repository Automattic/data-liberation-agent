import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { describe, expect, it } from 'vitest';
import { recordEntranceStartup } from '../entrance-startup.js';
import { createReferenceCollector, priorFidelityReference, type FidelityReference } from './reference.js';

describe( 'resumed reference collection', () => {
	it( 'keeps the frozen reference of routes a resumed capture reuses', () => {
		const directory = mkdtempSync( join( tmpdir(), 'reference-resume-' ) );
		const sourceUrl = 'https://example.com/';
		const receipt = join( directory, 'capture-receipt.json' );
		writeFileSync( receipt, JSON.stringify( { routes: [ { url: sourceUrl, path: 'website/index.html' } ] } ) );
		const cell = { sourceUrl, profile: 'desktop', viewport: 1440, state: 'baseline' };
		const entry = { sourceUrl, viewport: 1440, viewportHeight: 900, device: 'desktop', profile: 'desktop', state: 'baseline', readiness: { ready: true, reasons: [] }, document: { path: 'reference/first/1440.html', sha256: 'abc' } };
		writeFileSync( join( directory, 'fidelity-reference.json' ), JSON.stringify( { schema: 'blocks-engine-capture/fidelity-reference/v1', captureId: 'first', sourceUrl, scope: { cells: [ cell ] }, entries: [ entry ] } ) );
		const resumed = createReferenceCollector( directory, sourceUrl, [ sourceUrl ], { resume: priorFidelityReference( directory, sourceUrl ) } );
		const manifest = JSON.parse( readFileSync( resumed.finalize( receipt ), 'utf8' ) ) as FidelityReference;
		expect( manifest ).toMatchObject( { captureId: 'first', scope: { cells: [ cell ] }, entries: [ { ...entry } ] } );
	} );

	it( 'recaptures a reused profile whose reference cell ran out of observation budget', () => {
		const directory = mkdtempSync( join( tmpdir(), 'reference-resume-budget-' ) );
		const sourceUrl = 'https://example.com/';
		const htmlPath = join( directory, 'index.html' );
		writeFileSync( htmlPath, '<!doctype html><title>Home</title>' );
		const ready = ( profile: string, viewport: number ) => ( { sourceUrl, viewport, viewportHeight: 900, device: profile, profile, state: 'baseline', readiness: { ready: true, reasons: [] } } );
		const entries = [
			ready( 'desktop', 390 ), ready( 'desktop', 768 ), ready( 'desktop', 1440 ), ready( 'mobile', 390 ), ready( 'mobile', 1440 ),
			{ sourceUrl, viewport: 768, viewportHeight: 900, device: 'mobile', profile: 'mobile', state: 'baseline', readiness: { ready: false, reasons: [ 'reference observation exceeded its budget' ] } },
		];
		const cells = entries.map( ( { sourceUrl, profile, viewport, state } ) => ( { sourceUrl, profile, viewport, state } ) );
		writeFileSync( join( directory, 'fidelity-reference.json' ), JSON.stringify( { schema: 'blocks-engine-capture/fidelity-reference/v1', captureId: 'first', sourceUrl, scope: { cells }, entries } ) );
		const resumed = createReferenceCollector( directory, sourceUrl, [ sourceUrl ], { resume: priorFidelityReference( directory, sourceUrl ) } );
		expect( resumed.incompleteSavedProfile( sourceUrl, { id: 'mobile', width: 390, height: 844 }, htmlPath ) ).toBe( true );
		expect( resumed.incompleteSavedProfile( sourceUrl, { id: 'desktop', width: 1440, height: 900 }, htmlPath ) ).toBe( false );
	} );

	it( 'recaptures a saved profile whose entrance its capture never saw play', () => {
		const directory = mkdtempSync( join( tmpdir(), 'reference-resume-entrance-' ) );
		const sourceUrl = 'https://example.com/';
		const resumed = createReferenceCollector( directory, sourceUrl, [ sourceUrl ], { resume: priorFidelityReference( directory, sourceUrl ) } );
		const html = join( directory, 'tablet.html' );
		const tablet = { id: 'tablet', width: 980, height: 1148 };
		writeFileSync( html, '<p id="a" data-blocks-engine-capture-viewport-entrance-loss="CSS viewport lifecycle was not observed">A</p>' );
		expect( resumed.incompleteSavedProfile( sourceUrl, tablet, html ) ).toBe( true );
		writeFileSync( html, '<p id="a" data-blocks-engine-capture-viewport-entrance-loss="Source CSS animation was cancelled before completion">A</p>' );
		expect( resumed.incompleteSavedProfile( sourceUrl, tablet, html ) ).toBe( false );
	} );

	it( 'recaptures a saved profile that never learned the startup pose of a ready width', () => {
		const directory = mkdtempSync( join( tmpdir(), 'reference-resume-startup-' ) );
		const sourceUrl = 'https://example.com/';
		const entries = [ 390, 768 ].map( viewport => ( { sourceUrl, viewport, viewportHeight: 900, device: 'desktop', profile: 'desktop', state: 'baseline', readiness: { ready: true, reasons: [] }, document: { path: `reference/${ viewport }.html`, sha256: 'abc' } } ) );
		writeFileSync( join( directory, 'fidelity-reference.json' ), JSON.stringify( { schema: 'blocks-engine-capture/fidelity-reference/v1', captureId: 'first', sourceUrl, scope: { cells: [] }, entries } ) );
		const resumed = createReferenceCollector( directory, sourceUrl, [ sourceUrl ], { resume: priorFidelityReference( directory, sourceUrl ) } );
		const html = join( directory, 'index.html' );
		const save = ( widths: number[] ) => writeFileSync( html, `<p id="a" data-blocks-engine-capture-viewport-entrance='${ JSON.stringify( {
			attributes: { class: { before: null, after: 'done' } }, rootMargin: '0px', threshold: [ 0.5 ], repeat: false, cssAnimations: [ { name: 'reveal', timing: {}, frames: [] } ],
			startupContexts: widths.map( width => ( { width, height: 900, started: false } ) ),
		} ) }'>A</p>` );
		const desktop = { id: 'desktop', width: 1440, height: 900 };
		save( [ 768 ] );
		expect( resumed.incompleteSavedProfile( sourceUrl, desktop, html ) ).toBe( true );
		save( [ 390, 768 ] );
		expect( resumed.incompleteSavedProfile( sourceUrl, desktop, html ) ).toBe( false );
	} );

	it( 'reloads a saved profile with no replay binding for CSS motion witnessed at startup', () => {
		const directory = mkdtempSync( join( tmpdir(), 'reference-resume-binding-' ) );
		const sourceUrl = 'https://example-bakery.test/';
		const profile = { id: 'desktop', width: 1440, height: 900 };
		const cell = { sourceUrl, profile: profile.id, viewport: profile.width, state: 'baseline' };
		const entry = { ...cell, device: profile.id, viewportHeight: profile.height, readiness: { ready: true, reasons: [] }, document: { path: 'reference/desktop.html', sha256: 'abc' } };
		writeFileSync( join( directory, 'fidelity-reference.json' ), JSON.stringify( { schema: 'blocks-engine-capture/fidelity-reference/v1', captureId: 'first', sourceUrl, scope: { cells: [ cell ] }, entries: [ entry ] } ) );
		const resumed = createReferenceCollector( directory, sourceUrl, [ sourceUrl ], { resume: priorFidelityReference( directory, sourceUrl ) } );
		const html = join( directory, 'saved.html' );
		writeFileSync( html, '<p id="loaf">Fresh bread</p>' );
		const record = ( id: string, started: boolean ) => recordEntranceStartup( directory, sourceUrl, profile.id, profile.width, { width: profile.width, height: profile.height, states: [ { id, started } ] } );
		record( 'loaf', false );
		expect( resumed.incompleteSavedProfile( sourceUrl, profile, html ) ).toBe( false );
		record( 'not-in-saved-document', true );
		expect( resumed.incompleteSavedProfile( sourceUrl, profile, html ) ).toBe( false );
		record( 'loaf', true );
		// A separate load saw playback, but the saved capture saw a cancellation
		// and explicitly settled the element rather than leaving it paused.
		writeFileSync( html, '<p id="loaf" style="animation-name: none !important; color: brown;">Fresh bread</p>' );
		expect( resumed.incompleteSavedProfile( sourceUrl, profile, html ) ).toBe( false );
		writeFileSync( html, '<p id="loaf">Fresh bread</p>' );
		expect( resumed.incompleteSavedProfile( sourceUrl, profile, html ) ).toBe( true );
	} );

	it( 'recaptures a resumed profile whose source document timed out before it arrived', () => {
		const directory = mkdtempSync( join( tmpdir(), 'reference-resume-' ) );
		const sourceUrl = 'https://example.com/';
		const cell = ( profile: string, viewport: number ) => ( { sourceUrl, profile, viewport, state: 'baseline' } );
		const entry = ( profile: string, viewport: number, reasons: string[] ) => ( { ...cell( profile, viewport ), viewportHeight: 900, device: profile, readiness: { ready: reasons.length === 0, reasons } } );
		writeFileSync( join( directory, 'fidelity-reference.json' ), JSON.stringify( { schema: 'blocks-engine-capture/fidelity-reference/v1', captureId: 'first', sourceUrl,
			scope: { cells: [ cell( 'desktop', 1440 ), cell( 'mobile', 390 ), cell( 'tablet', 768 ) ] },
			entries: [ entry( 'desktop', 1440, [ `TimeoutError: route.fetch: Timeout 29997ms exceeded.\nCall log:\n  - GET ${ sourceUrl }` ] ), entry( 'mobile', 390, [] ), entry( 'tablet', 768, [ 'source fonts pending or failed' ] ) ] } ) );
		const resumed = createReferenceCollector( directory, sourceUrl, [ sourceUrl ], { resume: priorFidelityReference( directory, sourceUrl ) } );
		const html = join( directory, 'saved.html' );
		writeFileSync( html, '<h1>Saved</h1>' );
		expect( resumed.incompleteSavedProfile( sourceUrl, { id: 'desktop', width: 1440, height: 900 }, html ) ).toBe( true );
		expect( resumed.incompleteSavedProfile( sourceUrl, { id: 'mobile', width: 390, height: 900 }, html ) ).toBe( false );
		expect( resumed.incompleteSavedProfile( sourceUrl, { id: 'tablet', width: 768, height: 900 }, html ) ).toBe( false );
	} );

	it( 'keeps what an interrupted capture had frozen, and recaptures a saved profile it had not reached', async () => {
		const directory = mkdtempSync( join( tmpdir(), 'reference-resume-interrupted-' ) );
		const sourceUrl = 'https://example.com/';
		const frozen = `${ sourceUrl }frozen`;
		const saved = `${ sourceUrl }saved`;
		const urls = [ sourceUrl, frozen, saved ];
		const desktop = { id: 'desktop', width: 1440, height: 900 };
		const html = join( directory, 'saved.html' );
		writeFileSync( html, '<h1>Saved</h1>' );
		const page = { viewportSize: () => ( { width: 1440, height: 900 } ), url: () => frozen } as unknown as Page;
		// No time is left for this route's observation: it is recorded as such, and the run is then stopped.
		const stopped = createReferenceCollector( directory, sourceUrl, urls );
		await stopped.observe( page, frozen, 'desktop', [], undefined, desktop, undefined, 0 );
		expect( existsSync( join( directory, 'fidelity-reference.json' ) ) ).toBe( false );
		const prior = priorFidelityReference( directory, sourceUrl )!;
		expect( prior.entries.map( entry => [ entry.sourceUrl, entry.viewport ] ) ).toEqual( [ [ frozen, 768 ], [ frozen, 1440 ] ] );

		// The same run with that route observed in time.
		for ( const entry of prior.entries ) entry.readiness = { ready: true, reasons: [] };
		const resumed = createReferenceCollector( directory, sourceUrl, urls, { resume: prior } );
		expect( resumed.incompleteSavedProfile( frozen, desktop, html ) ).toBe( false );
		expect( resumed.incompleteSavedProfile( saved, desktop, html ) ).toBe( true );
		const receipt = join( directory, 'capture-receipt.json' );
		writeFileSync( receipt, JSON.stringify( { routes: [ { url: frozen, path: 'website/frozen/index.html' } ] } ) );
		const manifest = JSON.parse( readFileSync( resumed.finalize( receipt ), 'utf8' ) ) as FidelityReference;
		expect( manifest.entries.filter( entry => entry.readiness.ready ) ).toHaveLength( 2 );
		expect( manifest ).not.toHaveProperty( 'interrupted' );

		// A finished capture leaves no trace of an interruption, and a route it did not freeze stays as it is.
		const finished = createReferenceCollector( directory, sourceUrl, urls, { resume: priorFidelityReference( directory, sourceUrl ) } );
		expect( finished.incompleteSavedProfile( saved, desktop, html ) ).toBe( false );
	} );
} );
