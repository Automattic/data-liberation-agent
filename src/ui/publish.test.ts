import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { publishSite } from './publish.js';
import { registerPublishTarget, unregisterPublishTarget } from '../lib/publish/index.js';

const dirs: string[] = [];
afterEach( () => {
	for ( const dir of dirs.splice( 0 ) ) rmSync( dir, { recursive: true, force: true } );
} );

function liberatedRun(): string {
	const dir = mkdtempSync( join( tmpdir(), 'liberation-publish-ui-' ) );
	dirs.push( dir );
	mkdirSync( join( dir, 'website' ), { recursive: true } );
	writeFileSync( join( dir, 'website', 'index.html' ), '<h1>Home</h1>' );
	writeFileSync( join( dir, 'capture-receipt.json' ), '{}' );
	return dir;
}

describe( 'publishSite', () => {
	it( 'publishes website/ from a run or website directory and rejects a file', async () => {
		const run = liberatedRun();
		const calls: string[] = [];
		registerPublishTarget( { name: 'recording', async publish( { directory } ) {
			calls.push( directory );
			return { target: 'recording', liveUrl: 'https://example.test/', files: 1, bytes: 13, notes: [] };
		} } );
		try {
			await publishSite( { directory: run, target: 'recording' } );
			await publishSite( { directory: join( run, 'website' ), target: 'recording' } );
			expect( calls ).toEqual( [ join( run, 'website' ), join( run, 'website' ) ] );
			calls.length = 0;
			await expect( publishSite( { directory: join( run, 'capture-receipt.json' ), target: 'recording' } ) ).rejects.toThrow( 'Not a directory' );
			expect( calls ).toEqual( [] );
		} finally { unregisterPublishTarget( 'recording' ); }
	} );
	it( 'rejects a plain directory before staging, attribution or upload', async () => {
		const plain = mkdtempSync( join( tmpdir(), 'liberation-publish-plain-' ) );
		dirs.push( plain );
		writeFileSync( join( plain, 'index.html' ), '<h1>Private</h1>' );
		const calls: string[] = [];
		registerPublishTarget( { name: 'never-called',
			async attribution() { calls.push( 'attribution' ); },
			async publish() { calls.push( 'publish' ); throw new Error( 'publisher must not execute' ); },
		} );
		try {
			await expect( publishSite( { directory: plain, target: 'never-called' } ) ).rejects.toThrow( 'Not a liberated site' );
			expect( calls ).toEqual( [] );
		} finally { unregisterPublishTarget( 'never-called' ); }
	} );
	it('cleans staging when the attribution hook fails', async () => {
		const run = liberatedRun();
		let staging = '';
		registerPublishTarget({ name: 'failed-attribution',
			async attribution({ directory }) { staging = directory; throw new Error('attribution failed'); },
			async publish() { throw new Error('publisher must not execute'); },
		});
		try {
			await expect(publishSite({ directory: run, target: 'failed-attribution' })).rejects.toThrow('attribution failed');
			expect(existsSync(staging)).toBe(false);
			expect(readFileSync(join(run, 'website', 'index.html'), 'utf8')).toBe('<h1>Home</h1>');
		} finally { unregisterPublishTarget('failed-attribution'); }
	});
	it.each([false, true])('stages destination attribution and preserves the artifact, publisher fails=%s', async (fail) => {
		const run = liberatedRun();
		let staging = '';
		registerPublishTarget({ name: 'attribution-test',
			async attribution({ directory }) {
				staging = directory;
				writeFileSync(join(directory, 'index.html'), readFileSync(join(directory, 'index.html'), 'utf8') + '<footer>Published by Target</footer>');
			},
			async publish({ directory }) {
				expect(readFileSync(join(directory, 'index.html'), 'utf8')).toContain('Published by Target');
				if (fail) throw new Error('publisher failed');
				return { target: 'attribution-test', liveUrl: 'https://example.test/', files: 1, bytes: 60, notes: [] };
			},
		});
		try {
			const result = publishSite({ directory: run, target: 'attribution-test' });
			if (fail) await expect(result).rejects.toThrow('publisher failed'); else await expect(result).resolves.toMatchObject({ files: 1 });
			expect(readFileSync(join(run, 'website', 'index.html'), 'utf8')).toBe('<h1>Home</h1>');
			expect(existsSync(staging)).toBe(false);
		} finally { unregisterPublishTarget('attribution-test'); }
	});
	it('publishes without adding attribution by default', async () => {
		const run = liberatedRun();
		registerPublishTarget({ name: 'plain-test', async publish({ directory }) {
			expect(readFileSync(join(directory, 'index.html'), 'utf8')).toBe('<h1>Home</h1>');
			return { target: 'plain-test', liveUrl: 'https://example.test/', files: 1, bytes: 13, notes: [] };
		} });
		try { await publishSite({ directory: run, target: 'plain-test' }); }
		finally { unregisterPublishTarget('plain-test'); }
	});
	it( 'rejects an unknown target and names the ones that exist', async () => {
		await expect(
			publishSite( { directory: liberatedRun(), target: 'nowhere' } )
		).rejects.toThrow( /Unknown publish target "nowhere"\. Available: spacefast\./ );
	} );
} );
