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
		expect( resumed.readyDocuments() ).toEqual( [ { sourceUrl, viewport: 1440, document: entry.document } ] );
		const manifest = JSON.parse( readFileSync( resumed.finalize( receipt ), 'utf8' ) ) as FidelityReference;
		expect( manifest ).toMatchObject( { captureId: 'first', scope: { cells: [ cell ] }, entries: [ { ...entry } ] } );
	} );
} );
