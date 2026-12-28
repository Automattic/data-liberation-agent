import { beforeAll, describe, expect, vi } from 'vitest';
import { it } from '../../../test/browser.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, devices } from 'playwright';
import { SOURCE_NAVIGATION_LIMITS } from '../source-navigation.js';
import { SETTLE_WINDOWS } from './settle-windows.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { startStaticServer } from '../static-server.js';
import type { ManifestEntry } from './manifest-queue.js';
import type { ScreenshotResult } from './types.js';
import { serveDeviceModeFixtures } from './device-mode-fixture.js';

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'device-mode capture', () => {
	const fixtures = serveDeviceModeFixtures();
	const { documentLoads, capture } = fixtures;
	let origin: string;
	beforeAll( () => { origin = fixtures.origin; } );

	describe( 'a site whose phone view is CSS reflow', () => {
		let run: { outputDir: string; result: ScreenshotResult; entries: Record< string, ManifestEntry > };
		beforeAll( async () => { run = await capture( 'responsive', { routes: [ 'about' ] } ); }, 120_000 );

		it( 'decides reflow-only and captures one desktop profile per route', () => {
			expect( run.result.deviceMode ).toMatchObject( {
				mode: 'reflow-only', requested: 'auto', serverHtml: 'identical',
				structure: { differingPaths: 0 },
				routes: { checked: 2, reflowOnly: 2, dual: [] },
			} );
			expect( run.result.deviceMode!.structure!.desktopElements ).toBeGreaterThan( 10 );
			expect( run.result.captured ).toBe( 2 );
			for ( const entry of Object.values( run.entries ) ) {
				expect( Object.keys( entry.profiles ?? {} ) ).toEqual( [ 'desktop' ] );
				expect( entry.mobileHtml ).toBeUndefined();
				expect( entry.deviceMode ).toMatchObject( { mode: 'reflow-only' } );
				if ( entry.deviceMode!.inheritedFrom ) expect( entry.deviceMode!.serverHtml ).toMatch( /^identical/ );
				else expect( entry.deviceMode!.structure ).toMatchObject( { differingPaths: 0 } );
				// The check blocks images, media and fonts and settles briefly.
				expect( entry.deviceMode!.checkMs ).toBeLessThan( 8_000 );
			}
		} );

		it( 'captures the phone-only menu on the entrypoint and nothing the desktop pass probes', () => {
			// Search is visible at both widths, so only the desktop pass probes it;
			// the phone-only More disclosure is restored in place by desktop hydration.
			expect( run.result.deviceMode!.phoneProbe ).toEqual( { status: 'captured', triggers: 1, captured: 1 } );
			const home = run.entries[ `${ origin }/responsive/` ]!;
			expect( home.interactions?.states.find( state => state.trigger.label === 'Search' ) ).toMatchObject( { status: 'captured', dialog: { id: 'search' } } );
			const menu = home.interactions?.states.find( state => state.trigger.label === 'Menu' );
			expect( menu ).toMatchObject( { status: 'captured', dialog: { id: 'drawer' } } );
			expect( menu!.dialog!.html ).toContain( 'About' );
			expect( JSON.stringify( home.interactions ) ).not.toContain( 'data-lib-desktop-control' );
			// The shared header carries the phone-only menu to every route whose header matches.
			const about = run.entries[ `${ origin }/responsive/about` ]!;
			expect( about.sharedChrome ).toMatchObject( { chromeReused: true } );
			expect( about.interactions?.states.find( state => state.trigger.label === 'Menu' ) ).toMatchObject( { status: 'captured', dialog: { id: 'drawer' }, reusedFrom: `${ origin }/responsive/` } );
			expect( run.result.sharedChrome?.routes ).toMatchObject( { checked: 2, reused: 2, probedInPlace: [] } );
		} );

		it( 'exports a single document that reflows at 390 px and opens the captured menu', async ({ newPage }) => {
			const receiptPath = exportWebsiteCapture( { outputDir: run.outputDir, sourceUrl: `${ origin }/responsive/`, platform: 'neutral', summary: {}, failures: [], deviceMode: 'reflow-only' } );
			const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
			expect( receipt.routes ).toHaveLength( 2 );
			expect( receipt.sourceProfile ).toMatchObject( { variants: 'single', documentsPerRoute: 1 } );
			expect( receipt.discoveryDiagnostics.filter( ( row: { code: string } ) => row.code === 'route_profile_uncaptured' ) ).toEqual( [] );
			const site = await startStaticServer( join( run.outputDir, 'website' ) );

			try {
				const { defaultBrowserType: _type, ...iphone } = devices[ 'iPhone 17' ];
				const phone = await newPage( { ...iphone, viewport: { width: 390, height: 844 } } );
				await phone.goto( site.url );
				expect( await phone.evaluate( () => [ ...document.querySelectorAll( '.col' ) ].map( col => col.getBoundingClientRect().width ) ) ).toEqual( [ 390, 390 ] );
				expect( await phone.locator( '.links' ).isVisible() ).toBe( false );
				await phone.getByRole( 'button', { name: 'Menu' } ).click();
				await expect.poll( () => phone.getByRole( 'dialog', { name: 'Site menu' } ).getByText( 'About' ).isVisible() ).toBe( true );
				// A route other than the entrypoint opens the same menu.
				await phone.goto( new URL( 'about/', site.url ).href );
				await phone.getByRole( 'button', { name: 'Menu' } ).click();
				await expect.poll( () => phone.getByRole( 'dialog', { name: 'Site menu' } ).getByText( 'About' ).isVisible() ).toBe( true );
				const desktop = await newPage( { viewport: { width: 1440, height: 900 } } );
				await desktop.goto( site.url );
				expect( await desktop.evaluate( () => [ ...document.querySelectorAll( '.col' ) ].map( col => col.getBoundingClientRect().width ) ) ).toEqual( [ 720, 720 ] );
				expect( await desktop.getByRole( 'button', { name: 'Menu' } ).isVisible() ).toBe( false );
			} finally {

				await site.close();
			}
		}, 60_000 );
	} );

	it( 'carries a builder navbar\'s phone-only menu control to every route and opens and closes its drawer there', async ({ newPage }) => {
		const run = await capture( 'builder', { routes: [ 'about', 'contact' ] } );
		expect( run.result.deviceMode ).toMatchObject( { mode: 'reflow-only', phoneProbe: { status: 'captured', triggers: 1, captured: 1 } } );
		const menu = ( route: string ) => run.entries[ `${ origin }/builder/${ route }` ]!.interactions?.states.find( state => state.trigger.label === 'Menu' );
		// The same navbar at another depth is found by its classes and reused.
		expect( run.entries[ `${ origin }/builder/about` ]!.sharedChrome ).toMatchObject( { chromeReused: true, reusedStates: 1 } );
		expect( menu( 'about' ) ).toMatchObject( { status: 'captured', dialog: { role: 'menu' }, reusedFrom: `${ origin }/builder/` } );
		// A navbar whose links differ is probed in place at phone width.
		expect( run.entries[ `${ origin }/builder/contact` ]!.sharedChrome ).toMatchObject( { chromeReused: false } );
		expect( menu( 'contact' ) ).toMatchObject( { status: 'captured', dialog: { role: 'menu' } } );
		expect( menu( 'contact' )!.reusedFrom ).toBeUndefined();
		exportWebsiteCapture( { outputDir: run.outputDir, sourceUrl: `${ origin }/builder/`, platform: 'neutral', summary: {}, failures: [], deviceMode: 'reflow-only' } );
		const site = await startStaticServer( join( run.outputDir, 'website' ) );

		try {
			const phone = await newPage( { viewport: { width: 390, height: 844 } } );
			for ( const route of [ '', 'about/', 'contact/' ] ) {
				await phone.goto( new URL( route, site.url ).href );
				await phone.getByText( 'Menu', { exact: true } ).click();
				await expect.poll( () => phone.getByRole( 'dialog' ).getByText( 'About' ).isVisible() ).toBe( true );
				// The drawer's own Close control closes it; no generated one is added.
				expect( await phone.locator( 'button[data-blocks-engine-capture-dialog-close]' ).count() ).toBe( 0 );
				await phone.getByRole( 'dialog' ).getByText( 'Close', { exact: true } ).click();
				await expect.poll( () => phone.getByRole( 'dialog' ).getByText( 'About' ).isVisible() ).toBe( false );
			}
		} finally {

			await site.close();
		}
	}, 120_000 );

	it( 'records the phone-only menu under the desktop document\'s identity when a runtime numbers controls per rendering', async ({ newPage }) => {
		const run = await capture( 'counter' );
		expect( run.result.deviceMode ).toMatchObject( { mode: 'reflow-only', phoneProbe: { status: 'captured', triggers: 1, captured: 1 } } );
		const home = run.entries[ `${ origin }/counter/` ]!;
		const state = ( label: string ) => home.interactions?.states.find( item => item.trigger.label === label );
		// The phone rendering numbered the menu button `1`, the desktop document's
		// More. Its ID differs per rendering, so it is named by position.
		expect( state( 'Menu' ) ).toMatchObject( { status: 'captured', trigger: { selector: 'body > nav:nth-of-type(1) > button:nth-of-type(2)' }, dialog: { id: 'drawer' } } );
		expect( state( 'Menu' )!.trigger.id ).toBeUndefined();
		expect( state( 'More' ) ).toMatchObject( { status: 'captured', trigger: { id: '1' }, dialog: { id: 'more-list' } } );
		exportWebsiteCapture( { outputDir: run.outputDir, sourceUrl: `${ origin }/counter/`, platform: 'neutral', summary: {}, failures: [], deviceMode: 'reflow-only' } );
		const site = await startStaticServer( join( run.outputDir, 'website' ) );

		try {
			const phone = await newPage( { viewport: { width: 390, height: 844 } } );
			await phone.goto( site.url );
			await phone.getByRole( 'button', { name: 'Menu' } ).click();
			await expect.poll( () => phone.getByRole( 'menu', { name: 'Site menu' } ).getByText( 'About' ).isVisible() ).toBe( true );
			await phone.keyboard.press( 'Escape' );
			await expect.poll( () => phone.getByRole( 'menu', { name: 'Site menu' } ).getByText( 'About' ).isVisible() ).toBe( false );
			const desktop = await newPage( { viewport: { width: 1440, height: 900 } } );
			await desktop.goto( site.url );
			await desktop.getByRole( 'button', { name: 'More' } ).click();
			await expect.poll( () => desktop.getByRole( 'menu', { name: 'More pages' } ).getByText( 'Extra' ).isVisible() ).toBe( true );
		} finally {

			await site.close();
		}
	}, 120_000 );

	it( 'keeps the desktop More menu when a dual route\'s phone document numbers another control with its id', async ({ newPage }) => {
		const run = await capture( 'counter-dual' );
		expect( run.result.deviceMode ).toMatchObject( { mode: 'dual', serverHtml: 'different' } );
		const home = run.entries[ `${ origin }/counter-dual/` ]!;
		expect( Object.keys( home.profiles ?? {} ).sort() ).toEqual( [ 'desktop', 'mobile' ] );
		// The phone document's `#1` is its menu button; the desktop `#1` is More.
		const evidence = home.interactions!;
		expect( evidence.states.find( state => state.trigger.id === '1' ) ).toMatchObject( { trigger: { label: 'More' }, dialog: { id: 'more-list' } } );
		const numbered = ( evidence.components ?? [] ).filter( component => component.selector === '#\\31 ' );
		expect( numbered[ 0 ]!.states.map( state => state.evidence?.dialog?.id ) ).toEqual( [ undefined, 'more-list' ] );
		exportWebsiteCapture( { outputDir: run.outputDir, sourceUrl: `${ origin }/counter-dual/`, platform: 'neutral', summary: {}, failures: [], deviceMode: 'dual' } );
		const site = await startStaticServer( join( run.outputDir, 'website' ) );

		try {
			// The phone pass's menu evidence is kept beside it, not dropped.
			const phone = await newPage( { viewport: { width: 390, height: 844 } } );
			await phone.goto( site.url );
			await phone.getByRole( 'button', { name: 'Menu' } ).click();
			await expect.poll( () => phone.getByRole( 'menu', { name: 'Site menu' } ).getByText( 'About' ).isVisible() ).toBe( true );
			const desktop = await newPage( { viewport: { width: 1440, height: 900 } } );
			await desktop.goto( site.url );
			await desktop.getByRole( 'button', { name: 'More' } ).click();
			await expect.poll( () => desktop.getByRole( 'menu', { name: 'More pages' } ).getByText( 'Extra' ).isVisible() ).toBe( true );
		} finally {

			await site.close();
		}
	}, 120_000 );

	it( 'keeps both captures when the server sends phones different HTML', async () => {
		const run = await capture( 'by-agent' );
		expect( run.result.deviceMode ).toMatchObject( { mode: 'dual', serverHtml: 'different' } );
		expect( run.result.deviceMode!.reason ).toContain( 'different HTML' );
		const entry = Object.values( run.entries )[ 0 ]!;
		expect( Object.keys( entry.profiles ?? {} ).sort() ).toEqual( [ 'desktop', 'mobile' ] );
		expect( readFileSync( join( run.outputDir, entry.mobileHtml! ), 'utf8' ) ).toContain( 'Download our app' );
	}, 120_000 );

	it( 'captures only the route whose script builds a different phone DOM in both profiles', async () => {
		let stderr = '';
		const write = vi.spyOn( process.stderr, 'write' ).mockImplementation( chunk => { stderr += String( chunk ); return true; } );
		let run: Awaited< ReturnType< typeof capture > >;
		try {
			run = await capture( 'mixed', { routes: [ 'promo', 'runtime' ] } );
		} finally { write.mockRestore(); }
		// Resource-dependent DOM must not manufacture a second device document.
		expect( run.entries[ `${ origin }/mixed/runtime` ]!.deviceMode!.mode ).toBe( 'reflow-only' );
		for ( const route of [ 'promo', 'runtime' ] ) {
			const url = `${ origin }/mixed/${ route }`;
			// The request pair hands its bytes to rendered checks and capture.
			// Phone UA remains a separate request; resizing needs no new document.
			expect( documentLoads.get( `/mixed/${ route }` ) ).toBe( 2 );
			expect( run.entries[ url ]!.profiles!.desktop!.phases!.some( phase => phase.phase === 'device-check' ) ).toBe( true );
			const line = stderr.split( '\n' ).find( line => line.startsWith( '[timing] route-phases ' ) && line.includes( url ) )!;
			expect( JSON.parse( line.slice( '[timing] route-phases '.length ) )[ 'device-check' ] ).toBeGreaterThan( 0 );
		}
		const runtime = run.entries[ `${ origin }/mixed/runtime` ]!.deviceMode!;
		expect( runtime ).toMatchObject( { mode: 'reflow-only', reason: expect.stringContaining( 'export treats as equivalent' ) } );
		expect( runtime.rechecked ).toBeUndefined();
		expect( runtime.checkTimings ).toEqual( { navigate: expect.any( Number ), settle: expect.any( Number ), equivalence: expect.any( Number ), recheck: 0 } );
		const timing = stderr.split( '\n' ).find( line => line.startsWith( '[timing] device-check ' ) && line.includes( '/mixed/runtime' ) )!;
		expect( JSON.parse( timing.slice( '[timing] device-check '.length ) ) ).toMatchObject( runtime.checkTimings! );
		// The image loads in capture and inserts real content. The matched blocked
		// comparison pair must still agree; full desktop versus blocked phone did not.
		expect( readFileSync( join( run.outputDir, run.entries[ `${ origin }/mixed/runtime` ]!.html! ), 'utf8' ) ).toContain( 'Image loaded' );
		const home = `${ origin }/mixed/`;
		const promo = `${ origin }/mixed/promo`;
		expect( run.result.deviceMode ).toMatchObject( { mode: 'reflow-only', routes: { checked: 3, reflowOnly: 2, dual: [ { url: promo } ] } } );
		expect( run.result.deviceMode!.routes!.dual[ 0 ]!.reason ).toContain( 'aside' );
		expect( run.entries[ home ]!.deviceMode ).toMatchObject( { mode: 'reflow-only' } );
		expect( run.entries[ promo ]!.deviceMode ).toMatchObject( { mode: 'dual', structure: { differingPaths: 1 }, rechecked: true, switchWidth: 600 } );
		expect( run.entries[ promo ]!.deviceMode!.checkTimings!.recheck ).toBeGreaterThanOrEqual( SETTLE_WINDOWS.deviceRecheckMs );
		expect( Object.keys( run.entries[ home ]!.profiles ?? {} ) ).toEqual( [ 'desktop' ] );
		expect( run.entries[ home ]!.mobileHtml ).toBeUndefined();
		expect( Object.keys( run.entries[ promo ]!.profiles ?? {} ).sort() ).toEqual( [ 'desktop', 'mobile' ] );
		expect( readFileSync( join( run.outputDir, run.entries[ promo ]!.mobileHtml! ), 'utf8' ) ).toContain( 'Phone promo' );
		// Export reads the phone document of the dual route only.
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir: run.outputDir, sourceUrl: home, platform: 'neutral', summary: {}, failures: [], deviceMode: 'reflow-only' } ), 'utf8' ) );
		const route = ( url: string ) => receipt.routes.find( ( row: { url: string } ) => row.url === url );
		expect( route( home ).responsiveVariants ).toBeUndefined();
		expect( route( promo ).responsiveVariants ).toBeDefined();
		expect( readFileSync( join( run.outputDir, 'website', 'promo', 'index.html' ), 'utf8' ) ).toContain( 'Phone promo' );
		expect( readFileSync( join( run.outputDir, 'website', 'index.html' ), 'utf8' ) ).not.toContain( 'Phone promo' );
	}, 120_000 );

	it( 'keeps export-equivalent reorders reflow-only but captures real structure changes twice', async () => {
		const run = await capture( 'reorder', { routes: [ 'empty-ul', 'move-content', 'move-img' ] } );
		const base = `${ origin }/reorder`;
		const expected: ReadonlyArray< readonly [ string, 'reflow-only' | 'dual' ] > = [
			[ 'empty-ul', 'reflow-only' ],
			[ 'move-content', 'dual' ],
			[ 'move-img', 'reflow-only' ],
		];
		for ( const [ route, mode ] of expected ) {
			expect( run.entries[ `${ base }/${ route }` ]!.deviceMode ).toMatchObject( { mode } );
		}
		expect( run.result.deviceMode ).toMatchObject( { mode: 'reflow-only', routes: { checked: 4, reflowOnly: 3,
			dual: [ { url: `${ base }/move-content` } ] } } );
		// Export also ignores image placement, so that reorder avoids a second capture.
		expect( run.entries[ `${ base }/move-img` ]!.deviceMode!.reason ).toContain( 'export treats as equivalent' );
		expect( Object.keys( run.entries[ `${ base }/move-img` ]!.profiles ?? {} ) ).toEqual( [ 'desktop' ] );
		expect( Object.keys( run.entries[ `${ base }/empty-ul` ]!.profiles ?? {} ) ).toEqual( [ 'desktop' ] );
		expect( Object.keys( run.entries[ `${ base }/move-content` ]!.profiles ?? {} ).sort() ).toEqual( [ 'desktop', 'mobile' ] );
	}, 120_000 );

	it( 'avoids a rendered timeout when request evidence already proves the slow route', async () => {
		// Request-only evidence arrives outside the shrunk rendering budget.
		// A covered route need not navigate either comparison page at all.
		const limits = SOURCE_NAVIGATION_LIMITS as { timeoutMs: number };
		const budget = limits.timeoutMs;
		limits.timeoutMs = 3_000;
		try {
			const run = await capture( 'slow', { routes: [ 'late' ] } );
			const late = `${ origin }/slow/late`;
			expect( run.result.deviceMode ).toMatchObject( { mode: 'reflow-only' } );
			expect( run.entries[ late ]!.deviceMode ).toMatchObject( { mode: 'reflow-only', inheritedFrom: `${ origin }/slow/` } );
			expect( Object.keys( run.entries[ late ]!.profiles ?? {} ) ).toEqual( [ 'desktop' ] );
			expect( readFileSync( join( run.outputDir, run.entries[ late ]!.html! ), 'utf8' ) ).toContain( 'Welcome' );
		} finally {
			limits.timeoutMs = budget;
		}
	}, 120_000 );

	it( 'keeps both captures whenever the adapter selects among device documents', async () => {
		const run = await capture( 'responsive', { deviceDocumentSelection: true } );
		expect( run.result.deviceMode ).toMatchObject( { mode: 'dual', reason: 'the adapter declares per-device documents (documentSelection)' } );
		expect( run.result.deviceMode!.serverHtml ).toBeUndefined();
		expect( Object.keys( Object.values( run.entries )[ 0 ]!.profiles ?? {} ).sort() ).toEqual( [ 'desktop', 'mobile' ] );
	}, 120_000 );
} );
