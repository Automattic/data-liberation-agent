import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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
} );
