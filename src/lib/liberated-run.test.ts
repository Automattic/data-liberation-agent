import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveLiberatedRun } from './liberated-run.js';

describe( 'resolveLiberatedRun', () => {
	let dir: string;
	beforeEach( () => {
		dir = mkdtempSync( join( tmpdir(), 'liberated-run-' ) );
		mkdirSync( join( dir, 'website' ) );
	} );
	afterEach( () => rmSync( dir, { recursive: true, force: true } ) );

	it( 'resolves the run directory and its website directory to the same run', () => {
		const receiptPath = join( dir, 'capture-receipt.json' );
		writeFileSync( receiptPath, '{}' );
		const run = { runDir: dir, websiteDir: join( dir, 'website' ), receiptPath };
		expect( resolveLiberatedRun( dir ) ).toEqual( run );
		expect( resolveLiberatedRun( join( dir, 'website' ) ) ).toEqual( run );
	} );

	it( 'rejects a directory with no receipt', () => {
		expect( () => resolveLiberatedRun( dir ) ).toThrow( /Not a liberated site: .*capture-receipt\.json/ );
	} );

	it( 'rejects a path that is not a directory', () => {
		writeFileSync( join( dir, 'file' ), '' );
		expect( () => resolveLiberatedRun( join( dir, 'file' ) ) ).toThrow( 'Not a directory' );
	} );
} );
