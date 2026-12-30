import { beforeAll, describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { captureScreenshots } from './screenshotter.js';
import { useShippedSettleWindows } from '../../../test/settle-windows.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { createReferenceCollector } from '../fidelity/reference.js';
import { checkFidelity } from '../fidelity/check.js';
import type { ManifestEntry } from './manifest-queue.js';
import { serveDeviceModeFixtures } from './device-mode-fixture.js';

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'device-mode capture: layouts and switches', () => {
	const fixtures = serveDeviceModeFixtures();
	const { parent, directories, capture } = fixtures;
	let origin: string;
	beforeAll( () => { origin = fixtures.origin; } );

	it( 'probes where a runtime-revealed phone document starts and guards the export at that width', async ({ newPage }) => {
		const run = await capture( 'switch' );
		const entry = run.entries[ `${ origin }/switch/` ]!;
		expect( entry.deviceMode ).toMatchObject( { mode: 'dual', reason: expect.stringContaining( '+phone' ), switchWidth: 767 } );
		writeFileSync( join( run.outputDir, 'breakpoints.json' ), JSON.stringify( { minWidth: [ 1024 ], maxWidth: [ 767, 1279 ] } ) );
		exportWebsiteCapture( { outputDir: run.outputDir, sourceUrl: `${ origin }/switch/`, platform: 'generic', summary: {}, failures: [] } );
		const html = readFileSync( join( run.outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).not.toContain( '(min-width:1280px)' );

		{
			const tab = await newPage();
			for ( const [ width, items ] of [ [ 390, 0 ], [ 767, 0 ], [ 768, 4 ], [ 900, 4 ], [ 1024, 4 ], [ 1440, 4 ] ] ) {
				await tab.setViewportSize( { width, height: 900 } );
				await tab.setContent( html );
				const visible = await tab.evaluate( () => [ ...document.querySelectorAll( '.item' ) ].filter( item => item.getClientRects().length > 0 && getComputedStyle( item ).visibility === 'visible' ).length );
				expect( { width, visible } ).toEqual( { width, visible: items } );
			}
		}
	}, 120_000 );

	// #1379: three structurally different layouts selected at min-width 1/800/1280.
	// Expected wall time: ~20s (one capture with frozen references, one compare).
	it( 'captures a middle width-range layout and selects every layout at the source\'s own boundaries', async ({ newPage }) => {
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'device-mode-layouts-' ) );
		directories.push( outputDir );
		const url = `${ origin }/layouts/`;
		const collector = createReferenceCollector( outputDir, url, [ url ] );
		await captureScreenshots( { urls: [ url ], primaryUrl: url, outputDir, concurrency: 1, settleMs: 50, learnFluid: false, force: true, deviceMode: 'auto',
			observeSource: collector.observe, declareSourceProfile: collector.declare } );
		const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as { entries: Record< string, ManifestEntry > };
		const entry = manifest.entries[ url ]!;
		expect( entry.deviceMode ).toMatchObject( { mode: 'dual', switchWidth: 799, middleLayout: { minWidth: 800, maxWidth: 1279 } } );
		// One viewport inside the middle range, at a common tablet width.
		expect( entry.profiles?.middle?.viewport.width ).toBe( 1024 );
		const receiptPath = exportWebsiteCapture( { outputDir, sourceUrl: url, platform: 'neutral', summary: {}, failures: [] } );
		collector.finalize( receiptPath );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.discoveryDiagnostics ?? [] ).not.toContainEqual( expect.objectContaining( { code: 'responsive_layout_uncaptured' } ) );
		expect( receipt.routes[ 0 ].responsiveVariants ).toMatchObject( {
			variants: 3, outcome: 'dual-structural',
			widthRanges: [ { document: 'mobile', maxWidth: 799 }, { document: 'middle', minWidth: 800, maxWidth: 1279 }, { document: 'desktop', minWidth: 1280 } ],
		} );
		expect( receipt.document_scope_classes ).toContain( 'data-blocks-engine-capture-middle-document' );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );

		{
			const tab = await newPage();
			for ( const [ width, layout ] of [ [ 390, 'phone' ], [ 768, 'phone' ], [ 799, 'phone' ], [ 800, 'middle' ], [ 1024, 'middle' ], [ 1279, 'middle' ], [ 1280, 'desktop' ], [ 1440, 'desktop' ] ] as const ) {
				await tab.setViewportSize( { width, height: 900 } );
				await tab.setContent( html );
				const visible = await tab.evaluate( () => [ ...document.querySelectorAll( '[data-layout]' ) ].filter( node => node.getClientRects().length > 0 ).map( node => node.getAttribute( 'data-layout' ) ) );
				expect( { width, visible } ).toEqual( { width, visible: [ layout ] } );
			}
		}
		// The gate: the copy against frozen source evidence at every width.
		const report = await checkFidelity( { directory: outputDir, widths: [ 390, 768, 1024, 1440 ], settleMs: 50 } );
		expect( report.scores.map( score => ( { viewport: score.viewport, pass: score.pass } ) ).sort( ( a, b ) => a.viewport - b.viewport ) )
			.toEqual( [ 390, 768, 1024, 1440 ].map( viewport => ( { viewport, pass: true } ) ) );
		expect( report.pass ).toBe( true );
	}, 180_000 );

	it( 'does not take a widget that mounts at a different moment per load for a middle layout', async () => {
		useShippedSettleWindows();
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'device-mode-late-' ) );
		directories.push( outputDir );
		const url = `${ origin }/late-widget/`;
		await captureScreenshots( { urls: [ url ], primaryUrl: url, outputDir, concurrency: 1, settleMs: 50, learnFluid: false, force: true, deviceMode: 'auto' } );
		const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as { entries: Record< string, ManifestEntry > };
		expect( manifest.entries[ url ]!.deviceMode ).toMatchObject( { mode: 'dual', switchWidth: 767 } );
		expect( manifest.entries[ url ]!.deviceMode ).not.toHaveProperty( 'middleLayout' );
	}, 180_000 );

	// A dual route with a middle layout whose slash form the server redirects:
	// every profile, the middle one included, aliases it to the served document,
	// whether it is the entrypoint or a route the canonical link adds.
	it( 'aliases a redirected middle-layout route to the document that serves', async () => {
		for ( const routes of [ [ '/moved/' ], [ '/moved', '/moved/' ] ] ) {
			mkdirSync( parent, { recursive: true } );
			const outputDir = mkdtempSync( join( parent, 'device-mode-moved-' ) );
			directories.push( outputDir );
			const urls = routes.map( route => `${ origin }${ route }` );
			// A route scope keeps exact addresses, so the slash form is its own route.
			await captureScreenshots( { urls, primaryUrl: urls[ 0 ], outputDir, concurrency: 1, settleMs: 50, learnFluid: false, force: true, deviceMode: 'auto',
				routeScope: { origin, pathPrefixes: [ '/moved' ] } } );
			const failures = join( outputDir, 'screenshots', 'failures.json' );
			expect( existsSync( failures ) ? JSON.parse( readFileSync( failures, 'utf8' ) ) : [] ).toEqual( [] );
			const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as { entries: Record< string, ManifestEntry > };
			expect( manifest.entries[ `${ origin }/moved/` ]?.redirectedTo ).toBe( `${ origin }/moved` );
			const target = manifest.entries[ `${ origin }/moved` ]!;
			expect( target.deviceMode ).toMatchObject( { mode: 'dual', middleLayout: { minWidth: 800, maxWidth: 1279 } } );
			expect( target.html ).toBeTruthy();
			expect( target.profiles?.middle?.html ).toBeTruthy();
		}
	}, 300_000 );

	it( 'confirms a transient entrypoint HTML difference before committing the site to dual', async () => {
		const run = await capture( 'transient' );
		expect( fixtures.transientPhoneServed ).toBe( true );
		expect( run.result.deviceMode ).toMatchObject( { mode: 'reflow-only', serverHtml: 'identical', serverHtmlFirstSample: 'different', serverHtmlResampled: true } );
	}, 120_000 );
} );
