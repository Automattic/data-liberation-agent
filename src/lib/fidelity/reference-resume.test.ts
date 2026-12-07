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
} );
