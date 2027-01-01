import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import type { ManifestEntry } from './screenshot/manifest-queue.js';
import { SETTLE_WINDOWS } from './screenshot/settle-windows.js';

const routes = 30;
const fixture = `
import { createServer } from 'node:http';
import { PerformanceObserver } from 'node:perf_hooks';
import { writeHeapSnapshot } from 'node:v8';
import { captureScreenshots } from './src/lib/screenshot/screenshotter.js';
import { SETTLE_WINDOWS } from './src/lib/screenshot/settle-windows.js';
import './test/source-address.js';

Object.assign(SETTLE_WINDOWS, ${ JSON.stringify( SETTLE_WINDOWS ) });
const outputDir = process.argv[2];
const server = createServer((request, response) => {
	const route = request.url?.match(/^\\/route-(\\d+)$/)?.[1];
	if (!route) { response.writeHead(404).end(); return; }
	const cards = Array.from({ length: 65 }, (_, i) =>
		'<article><h2>カード ' + route + '-' + i + '</h2><p>' +
		'日本語 Ελληνικά العربية '.repeat(45) + '</p><span>資料</span></article>').join('');
	response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
	response.end('<!doctype html><meta charset=utf-8><title>Route ' + route + '</title>' +
		'<style>main{display:grid;grid-template-columns:repeat(12,1fr)}article{overflow:hidden;height:12px}</style>' +
		'<main><dialog open id="details" aria-label="Details" style="position:relative;width:75vw;height:150px;overflow:auto">' +
		'<button aria-label="Close" onclick="details.close()">Close</button>' + cards + '</dialog><h1>Route ' + route +
		'</h1><p>Overview</p></main><script>document.addEventListener("keydown", e=>{if(e.key==="Escape")details.hidden=true})</script>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
let peak = 0;
let written = 0;
const sample = () => { peak = Math.max(peak, process.memoryUsage().heapUsed); };
const interval = setInterval(sample, 5);
const observer = new PerformanceObserver(sample);
observer.observe({ entryTypes: ['gc'] });
try {
	const result = await captureScreenshots({
		urls: Array.from({ length: ${ routes } }, (_, i) => origin + '/route-' + (i + 1)),
		outputDir, concurrency: 3, settleMs: 0, learnFluid: false,
		viewports: [{ id: 'desktop', width: 960, height: 720 }],
		onRouteCaptured(url) {
			sample();
			global.gc();
			console.log(JSON.stringify({ url, heap: process.memoryUsage().heapUsed, peak }));
			peak = 0;
			written++;
			if (process.env.DLA_ROUTE_MEMORY_SNAPSHOTS && (written === 3 || written === 29)) {
				writeHeapSnapshot(outputDir + '-' + written + '.heapsnapshot');
			}
		},
	});
	console.log(JSON.stringify({ captured: result.captured, failed: result.failed, skipped: result.skipped }));
} finally {
	observer.disconnect();
	clearInterval(interval);
	server.closeAllConnections();
	server.close();
}
`;

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'releases completed route evidence under a constrained client heap', async () => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( join( '.tmp-test', 'capture-route-memory-' ) );
	try {
		const runner = join( root, 'runner.mjs' );
		const outputDir = join( root, 'capture' );
		await build( {
			stdin: { contents: fixture, resolveDir: fileURLToPath( new URL( '../..', import.meta.url ) ) },
			outfile: runner, bundle: true, platform: 'node', format: 'esm', target: 'node20', minify: true,
			banner: { js: "import {createRequire} from 'node:module'; const require=createRequire(import.meta.url);" },
			external: [ 'playwright', 'single-file-cli' ],
		} );
		const child = spawn( process.execPath, [ '--expose-gc', '--max-old-space-size=128', runner, outputDir ], { timeout: 105_000, killSignal: 'SIGKILL' } );
		let stdout = '', stderr = '';
		child.stdout.setEncoding( 'utf8' ).on( 'data', chunk => { stdout += chunk; } );
		child.stderr.setEncoding( 'utf8' ).on( 'data', chunk => { stderr += chunk; } );
		const status = await new Promise< number | null >( ( resolve, reject ) => {
			child.once( 'error', reject );
			child.once( 'close', resolve );
		} );
		console.log( stdout );
		expect( status, stderr ).toBe( 0 );
		const rows = stdout.trim().split( '\n' ).map( line => JSON.parse( line ) );
		expect( rows.pop() ).toEqual( { captured: routes, failed: 0, skipped: 0 } );
		expect( rows ).toHaveLength( routes );
		expect( new Set( rows.map( row => row.url ) ).size ).toBe( routes );
		// Compare low-water marks across windows: the other two workers can
		// still have routes in flight. Skip startup/JIT warmup and allow metadata growth.
		const lowWater = ( start: number, end: number ) => Math.min( ...rows.slice( start, end ).map( row => row.heap ) );
		expect( lowWater( 23, 30 ) - lowWater( 5, 14 ) ).toBeLessThan( 3 * 1024 * 1024 );

		const { entries } = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as { entries: Record<string, ManifestEntry> };
		for ( const { url } of rows ) {
			const entry = entries[ url ];
			for ( const report of [ entry?.interactions, entry?.profiles?.desktop?.interactions ] ) {
				expect( report?.initialDialogs?.[0]?.dialog.html ).toContain( '日本語 Ελληνικά العربية' );
			}
		}
	} finally {
		if ( process.env.DLA_ROUTE_MEMORY_SNAPSHOTS ) console.log( `Capture and heap snapshots: ${ root }` );
		else rmSync( root, { recursive: true, force: true } );
	}
}, 115_000 );
