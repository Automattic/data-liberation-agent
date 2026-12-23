import { describe, expect, vi } from 'vitest';
import { it } from '../../../test/browser.js';

import * as cheerio from 'cheerio';
import postcss from 'postcss';
import { assembleResponsiveCapture } from '../responsive-assembly.js';
import { scopeCss } from '../css-scope.js';
import { RootClassEvidence, projectRootClassContracts, rootClassContracts, sampleRootClassLadder, sampleRootClasses } from './root-class-contracts.js';

describe( 'root class width contracts', () => {
	const runtime = '<script src="/runtime.js"></script><script>window.run = 1</script>';
	const initial = { width: 1440, html: [ 'b', 'a' ], body: [ 'wide' ] };
	const ladder = [ initial, { width: 768, html: [ 'a', 'b' ], body: [ 'narrow' ] } ];

	it( 'inherits proven samples with the same runtime and initial class sets and re-derives contracts', async () => {
		const evidence = new RootClassEvidence();
		const sample = vi.fn().mockResolvedValue( ladder );
		const first = await evidence.contracts( 'https://fixture.test/one', runtime, initial, sample );
		const inherited = await evidence.contracts( 'https://fixture.test/two', runtime, { ...initial, html: [ 'a', 'b' ] }, sample );
		expect( sample ).toHaveBeenCalledTimes( 1 );
		expect( inherited ).toEqual( { contracts: first.contracts, inheritedFrom: 'https://fixture.test/one' } );
		expect( inherited.contracts ).toEqual( rootClassContracts( ladder ) );
	} );

	it.each( [
		{ html: runtime.replace( '/runtime.js', '/other.js' ), initial },
		{ html: runtime.replace( 'window.run = 1', 'window.otherRuntime()' ), initial },
		{ html: runtime, initial: { ...initial, html: [ 'other' ] } },
		{ html: runtime, initial: { ...initial, body: [ 'other' ] } },
		{ html: runtime, initial: { ...initial, width: 1280 } },
	] )( 'samples afresh for a different runtime or initial root state: %j', async changed => {
		const evidence = new RootClassEvidence();
		const sample = vi.fn().mockResolvedValue( ladder );
		await evidence.contracts( 'https://fixture.test/one', runtime, initial, sample );
		expect( await evidence.contracts( 'https://fixture.test/two', changed.html, changed.initial, sample ) ).not.toHaveProperty( 'inheritedFrom' );
		expect( sample ).toHaveBeenCalledTimes( 2 );
	} );

	it( 'never records an unproven ladder or a changed initial observation', async () => {
		for ( const observations of [ undefined, [ { ...initial, body: [ 'changed' ] } ] ] ) {
			const evidence = new RootClassEvidence();
			const sample = vi.fn().mockResolvedValue( observations );
			await evidence.contracts( 'https://fixture.test/one', runtime, initial, sample );
			expect( await evidence.contracts( 'https://fixture.test/two', runtime, initial, sample ) ).not.toHaveProperty( 'inheritedFrom' );
			expect( sample ).toHaveBeenCalledTimes( 2 );
		}
	} );

	it( 'ignores server-declared per-route root classes but still keys on runtime-added ones', async () => {
		const page = ( id: string ) => `<html><body class="collection-${ id } collection-type-page">${ runtime }</body></html>`;
		const observed = ( id: string, extra: string[] = [] ) => ( { width: 1440, html: [], body: [ `collection-${ id }`, 'collection-type-page', 'js-ready', ...extra ].sort() } );
		const evidence = new RootClassEvidence();
		const sample = vi.fn().mockImplementation( async () => [ observed( 'one' ), { ...observed( 'one', [ 'tweak-narrow' ] ), width: 768 } ] );
		const first = await evidence.contracts( 'https://fixture.test/one', page( 'one' ), observed( 'one' ), sample );
		expect( first.contracts.map( contract => contract.class ) ).toEqual( [ 'tweak-narrow' ] );
		const inherited = await evidence.contracts( 'https://fixture.test/two', page( 'two' ), observed( 'two' ), sample );
		expect( inherited.inheritedFrom ).toBe( 'https://fixture.test/one' );
		expect( inherited.contracts ).toEqual( first.contracts.map( contract => ( { ...contract, evidence: expect.any( Array ) } ) ) );
		expect( sample ).toHaveBeenCalledTimes( 1 );
		// A different runtime-added class is runtime state, not authored identity.
		expect( await evidence.contracts( 'https://fixture.test/three', page( 'three' ), observed( 'three', [ 'other-runtime' ] ), sample ) ).not.toHaveProperty( 'inheritedFrom' );
		expect( sample ).toHaveBeenCalledTimes( 2 );
	} );

	it( 'does not record a route whose declared root classes change with width', async () => {
		const html = `<html><body class="declared">${ runtime }</body></html>`;
		const start = { width: 1440, html: [], body: [ 'declared' ] };
		const evidence = new RootClassEvidence();
		const sample = vi.fn().mockResolvedValue( [ start, { width: 768, html: [], body: [] } ] );
		await evidence.contracts( 'https://fixture.test/one', html, start, sample );
		expect( await evidence.contracts( 'https://fixture.test/two', html, start, sample ) ).not.toHaveProperty( 'inheritedFrom' );
		expect( sample ).toHaveBeenCalledTimes( 2 );
	} );

	it( 'reuses a proven ladder with no contracts', async () => {
		const evidence = new RootClassEvidence();
		const sample = vi.fn().mockResolvedValue( [ initial, { ...initial, width: 768 } ] );
		await evidence.contracts( 'https://fixture.test/one', runtime, initial, sample );
		expect( await evidence.contracts( 'https://fixture.test/two', runtime, initial, sample ) ).toEqual( { contracts: [], inheritedFrom: 'https://fixture.test/one' } );
		expect( sample ).toHaveBeenCalledTimes( 1 );
	} );

	it( 'rejects disjoint observations and flags present at the wide capture', () => {
		const sample = ( width: number, body: string[] ) => ( { width, body, html: [] } );
		expect( rootClassContracts( [ sample( 768, [ 'a', 'wide' ] ), sample( 1024, [ 'wide' ] ), sample( 1280, [ 'a', 'wide' ] ), sample( 1440, [ 'wide' ] ) ] ) ).toEqual( [] );
		expect( rootClassContracts( [ sample( 768, [] ), sample( 1024, [ 'middle' ] ), sample( 1280, [] ), sample( 1440, [] ) ] )[ 0 ] ).toMatchObject( { class: 'middle', minWidth: 1024, maxWidth: 1279 } );
	} );

	it( 'keeps linked sheets shared and emits only contextual width-gated aliases after them', () => {
		const contracts = rootClassContracts( [
			{ width: 768, html: [], body: [ 'c' ] },
			{ width: 1280, html: [], body: [] },
			{ width: 1440, html: [], body: [] },
		] );
		const link = '<link rel="stylesheet" href="https://fixture.test/css/theme.css" media="screen">';
		const desktop = `<html><head>${ link }</head><body><main class="x">Desktop</main></body></html>`;
		const mobile = `<html><head>${ link }</head><body><nav>Phone menu</nav><main>Mobile</main></body></html>`;
		const projected = projectRootClassContracts( desktop, contracts, () => ( {
			css: '.unrelated{color:red}@media (max-width:1279px){.c .x{background:url(./texture.png)}}',
			url: 'https://fixture.test/css/theme.css',
		} ) );
		const $ = cheerio.load( projected );
		expect( $( 'link' ).toString() ).toBe( link );
		expect( $( 'style' ) ).toHaveLength( 1 );
		expect( $( 'link' ).next().is( 'style' ) ).toBe( true );
		expect( $( 'style' ).attr( 'media' ) ).toBe( 'screen' );
		const css = postcss.parse( $( 'style' ).text() );
		expect( css.nodes ).toHaveLength( 1 );
		expect( css.first ).toMatchObject( { type: 'atrule', name: 'media', params: '(max-width:1279px)' } );
		expect( $( 'style' ).text() ).toBe( '@media (max-width:1279px){@media (min-width:768px) and (max-width:1279px){body:is(*,.c) .x{background:url("https://fixture.test/css/texture.png")}}}' );
		expect( $( 'html' ).attr( 'data-blocks-engine-capture-root-class-contracts' ) ).toBe( JSON.stringify( contracts ) );
		const assembled = assembleResponsiveCapture( {
			rawDesktopHtml: projected, rawMobileHtml: mobile,
			portableDesktopHtml: projected, portableMobileHtml: mobile,
		} );
		expect( assembled.hasMobileDocument ).toBe( true );
		const result = cheerio.load( assembled.html );
		expect( result( 'link[rel="stylesheet"]' ) ).toHaveLength( 1 );
		expect( result( 'link' ).toString() ).toBe( link );
		expect( assembled.html ).not.toContain( '@import' );
		expect( assembled.html ).not.toContain( '.unrelated' );
	} );

	it( 'keeps the captured document and discards width evidence when a resize triggers a reload', async ({ newPage, serve }) => {
		const { origin } = await serve( ( _request, response ) => {
			response.setHeader( 'Content-Type', 'text/html' );
			response.end( '<body><script>matchMedia("(max-width: 800px)").onchange = () => location.reload()</script>' );
		} );
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.goto( origin );
		await page.evaluate( () => document.body.id = 'captured' );
		const reasons: string[] = [];
		const samples = await sampleRootClassLadder( page, [ 768 ], reason => reasons.push( reason ) );
		expect( await page.locator( 'body' ).getAttribute( 'id' ) ).toBe( 'captured' );
		expect( samples ).toBeUndefined();
		expect( reasons ).toContainEqual( expect.stringContaining( 'navigation' ) );
		await page.reload();
		expect( await page.locator( 'body' ).getAttribute( 'id' ) ).toBeNull();
	} );

	// One local browser pass: about five seconds, with only CDP latency simulated.
	it( 'leaves a slow-resize ladder unproven only after restoring the viewport', async ({ newPage }) => {
		const original = { width: 1440, height: 900 };
		const page = await newPage( { viewport: original } );
		await page.setContent( '<main>Slow resize fixture</main>' );
		const setViewportSize = page.setViewportSize.bind( page );
		const resize = vi.spyOn( page, 'setViewportSize' ).mockImplementation( async size => {
			await new Promise( resolve => setTimeout( resolve, 1700 ) );
			await setViewportSize( size );
		} );
		const unproven: string[] = [];
		await expect( sampleRootClassLadder( page, [ 768 ], reason => unproven.push( reason ) ) ).resolves.toBeUndefined();
		expect( unproven ).toEqual( expect.arrayContaining( [ expect.stringContaining( 'root class source probe unproven' ) ] ) );
		expect( resize.mock.calls ).toEqual( [ [ { ...original, width: 768 } ], [ original ] ] );
		expect( page.viewportSize() ).toEqual( original );
		expect( await page.evaluate( () => innerWidth ) ).toBe( original.width );
	}, 15_000 );

	// Local browser fixture: about five seconds, no network or platform knowledge.
	it( 'proves width contracts through recurring main-thread long tasks', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			await page.setContent( `<div>Local width contract fixture</div><script>
				function measure(){document.body.classList.toggle('measured-wrap',innerWidth<1280)}
				addEventListener('resize',measure);measure();
				setInterval(()=>{const end=performance.now()+200;while(performance.now()<end){}},240);
			</script>` );
			const unproven: string[] = [];
			expect( await sampleRootClasses( page, undefined, reason => unproven.push( reason ) ) ).toEqual( [ {
				root: 'body', class: 'measured-wrap', minWidth: 768, maxWidth: 1279,
				evidence: [
					{ width: 768, html: [], body: [ 'measured-wrap' ] },
					{ width: 1024, html: [], body: [ 'measured-wrap' ] },
					{ width: 1280, html: [], body: [] },
					{ width: 1440, html: [], body: [] },
				],
			} ] );
			expect( unproven ).toEqual( [] );
			expect( page.viewportSize() ).toEqual( { width: 1440, height: 900 } );
			expect( await page.locator( 'body' ).getAttribute( 'class' ) ).toBe( '' );
		}
	}, 15_000 );

	// One browser pass: about ten seconds including unstable-width coverage.
	it( 'exports measurement-gated author CSS that survives responsive document scoping', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			await page.setContent( `<style>
				.layout{display:flex;flex-direction:row}
				@supports(display:flex){body.measured-wrap .layout{flex-direction:column}}
				.measured-wrap .label{color:rgb(1,2,3)}
				html.measured-root .label{font-weight:700}
				.descendant.measured-wrap{padding:17px}
			</style><div class="layout"><span class="label">Neutral fixture</span></div>
			<script>let timer;function measure(){document.body.classList.toggle('measured-wrap',innerWidth<1280);document.documentElement.classList.toggle('measured-root',innerWidth<1280)}addEventListener('resize',()=>{clearTimeout(timer);timer=setTimeout(measure,300)});measure()</script>` );
			const contracts = await sampleRootClasses( page );
			expect( page.viewportSize() ).toEqual( { width: 1440, height: 900 } );
			expect( await page.locator( 'body' ).getAttribute( 'class' ) ).toBe( '' );
			expect( contracts ).toEqual( expect.arrayContaining( [ expect.objectContaining( { root: 'body', class: 'measured-wrap', minWidth: 768, maxWidth: 1279,
				evidence: [
					{ width: 768, html: [ 'measured-root' ], body: [ 'measured-wrap' ] },
					{ width: 1024, html: [ 'measured-root' ], body: [ 'measured-wrap' ] },
					{ width: 1280, html: [], body: [] },
					{ width: 1440, html: [], body: [] },
				],
			} ) ] ) );
			// Restoration must also wait for a debounce, not merely set the viewport.
			await page.setViewportSize( { width: 1024, height: 900 } );
			await page.waitForTimeout( 600 );
			await sampleRootClasses( page, [ 768 ] );
			expect( await page.locator( 'body' ).getAttribute( 'class' ) ).toBe( 'measured-wrap' );
			await page.setViewportSize( { width: 1440, height: 900 } );
			await page.waitForTimeout( 600 );
			await page.locator( 'script' ).evaluateAll( nodes => nodes.forEach( node => node.remove() ) );
			const markup = ( await page.content() ).replace( '</head>', '<link rel="stylesheet" href="/theme.css"></head>' );
			const exported = projectRootClassContracts( markup, contracts, href => href === '/theme.css' ? {
				css: '.measured-wrap .label{letter-spacing:3px;background-image:url(./texture.png)}', url: 'https://fixture.test/css/theme.css',
			} : undefined );
			const $ = cheerio.load( exported );
			expect( JSON.parse( $( 'html' ).attr( 'data-blocks-engine-capture-root-class-contracts' )! ) ).toEqual( contracts );
			const css = $( 'style' ).text();
			expect( $( 'link' ) ).toHaveLength( 1 );
			expect( css ).toContain( 'https://fixture.test/css/texture.png' );
			expect( css ).not.toContain( ':is(*,.measured-wrap){padding' );
			for ( const scoped of [ false, true ] ) {
				await page.setContent( scoped ? `<style>${ scopeCss( css, { scope: '#desktop' } ) }</style><div id="desktop">${ $( 'body' ).html() }</div>` : exported );
				for ( const width of [ 768, 1024, 1440 ] ) {
					await page.setViewportSize( { width, height: 900 } );
					expect( await page.locator( '.layout' ).evaluate( node => getComputedStyle( node ).flexDirection ) ).toBe( width < 1280 ? 'column' : 'row' );
					expect( await page.locator( '.label' ).evaluate( node => getComputedStyle( node ).fontWeight ) ).toBe( width < 1280 ? '700' : '400' );
					expect( await page.locator( '.label' ).evaluate( node => getComputedStyle( node ).letterSpacing ) ).toBe( width < 1280 ? '3px' : 'normal' );
				}
			}
			// One unstable width cannot be skipped to infer a range over the gap.
			await page.setContent( `<script>
				setInterval(()=>{if(innerWidth===1024)document.body.classList.toggle('noisy')},80);
				addEventListener('resize',()=>document.body.classList.toggle('measured',innerWidth<1280));
			</script>` );
			const unproven: string[] = [];
			expect( await sampleRootClasses( page, undefined, reason => unproven.push( reason ) ) ).toEqual( [] );
			expect( unproven ).toEqual( [ expect.stringContaining( 'unproven at 1024px' ) ] );
			expect( page.viewportSize() ).toEqual( { width: 1440, height: 900 } );
		}
	}, 20_000 );
} );
