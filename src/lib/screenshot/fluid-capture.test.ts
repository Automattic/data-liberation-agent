import { describe, expect, vi } from 'vitest';
import { it } from '../../../test/browser.js';
import { mkdirSync, writeFileSync } from 'node:fs';

import { markInitialDocument, projectInitialDocument } from './initial-document.js';
import type { FluidMeasurementFacts } from './fluid-capture-facts.js';
import { fluidMeasurement } from './fluid-capture-decisions.js';

// The learner's properties with relative-offset learning.
const MEASURED_PROPERTIES = [ 'width', 'height', 'font-size', 'padding-top', 'transform-x', 'transform-y', 'transform-scale', 'inset-top', 'inset-left', 'min-height', 'left' ];
import { bandedWidths, DEFAULT_SWEEP_WIDTHS, sweepBand, type FluidSeriesMemo, type FluidSweepStats, fluidSweepLogLine, learnAndApplyFluidGeometry, refinementSeries, refinementWidths } from './fluid-capture.js';

describe( 'learnAndApplyFluidGeometry', () => {

	it.for( [
		{ name: 'redundant minimum without another sweep trigger', extra: '', expectedSweep: false, redundant: true },
		{ name: 'redundant minimum during another element sweep', extra: '<div id="vary"></div><script>const resize=()=>document.querySelector(\'#vary\').style.width=innerWidth/2+\'px\';addEventListener(\'resize\',resize);resize();</script>', expectedSweep: true, redundant: true },
		{ name: 'minimum taller than content', extra: '', expectedSweep: true, redundant: false },
	] )( 'handles $name', { timeout: 20_000 }, async ( { extra, expectedSweep, redundant }, { newPage } ) => {
		const page = await newPage( { viewport: { width: 1920, height: 900 } } );
		try {
			await page.setContent( `<style>.wrap{width:90%}</style><div class="wrap">${ 'reflowing content '.repeat(100) }</div>${ extra }
				<div class="pin"></div>
				<script>const fit=()=>{const el=document.querySelector('.wrap');el.style.minHeight='';el.style.minHeight=(el.offsetHeight${ redundant ? '' : '+200' })+'px'};addEventListener('resize',fit);addEventListener('load',fit);fit();document.querySelector('.pin').setAttribute('style','visibility:hidden;width:0;height:0;min-height:5px;position:absolute');</script>` );
			const result = await learnAndApplyFluidGeometry( page, { settleMs: 10 } );
			if ( expectedSweep ) expect( result.sampledWidths.length ).toBeGreaterThan( 3 );
			else expect( result.sampledWidths ).toEqual( [ 390, 768, 1920 ] );
			// Later capture phases resize again, and the source rewrites its minimum each time.
			await page.setViewportSize( { width: 1024, height: 900 } );
			await page.setViewportSize( { width: 1920, height: 900 } );
			const style = await page.locator( '.wrap' ).getAttribute( 'style' ) ?? '';
			// Learned rules live in the fluid sheet, so a redundant minimum shows
			// as neither an inline declaration nor a learned element.
			if ( redundant ) {
				expect( style ).not.toMatch( /min-height/i );
				expect( result.applied ).toBe( extra ? 1 : 0 );
			} else expect( result.applied ).toBeGreaterThan( 0 );
		} finally { await page.close(); }
	} );

	// One sweep (~6s): refitting replaces, rather than edits, the fitted span.
	it( 'exports learned geometry after resize-driven and post-learning fitted node replacement', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1920, height: 900 } } );
		try {
			await page.setContent( `<header><a>Phone title</a></header>
				<script>
				let fittedWidth = null, generation = 0;
				const fit = () => {
					if (fittedWidth === innerWidth) return;
					fittedWidth = innerWidth;
					document.querySelector('a').textContent = 'Phone title';
					const current = ++generation, start = performance.now();
					const frame = () => {
						if (current !== generation) return;
						if (performance.now() - start < 290) { requestAnimationFrame(frame); return; }
						const span = document.createElement('span');
						span.className = 'textFitted'; span.textContent = 'Phone title';
						span.style.fontSize = Math.min(30, Math.max(20, Math.floor((innerWidth - 86) / 11.69))) + 'px';
						document.querySelector('a').replaceChildren(span);
					}; requestAnimationFrame(frame);
				};
				addEventListener('resize', fit);
				addEventListener('load', () => requestAnimationFrame(fit));
				// Replace once in the microtask delivering the learner's first write:
				// this lands between rule application and authority activation.
				const replaceFitted = () => {
					const span = document.createElement('span');
					span.className = 'textFitted'; span.textContent = 'Phone title';
					span.style.fontSize = '30px';
					document.querySelector('a').replaceChildren(span);
				};
				const observer = new MutationObserver(() => {
					if (!document.querySelector('.textFitted')?.style.fontSize.includes('clamp(')) return;
					observer.disconnect(); replaceFitted();
				});
				observer.observe(document.querySelector('a'), {subtree:true, attributes:true, attributeFilter:['style']});
				window.replaceFitted = replaceFitted;
				</script>` );
			// Explicitly finish the delayed initial load before tagging the fitted span.
			await page.locator( '.textFitted' ).waitFor( { state: 'attached' } );
			await markInitialDocument( page );
			const initial = await page.content();
			const stderr = vi.spyOn( process.stderr, 'write' );
			const phaseStarted = Date.now();
			let result;
			let phaseMs;
			let timing;
			try {
				result = await learnAndApplyFluidGeometry( page, { settleMs: 10 } );
				phaseMs = Date.now() - phaseStarted;
				const lines = stderr.mock.calls.map( ( [ line ] ) => String( line ) ).filter( line => line.startsWith( '[timing] fluid ' ) );
				expect( lines ).toHaveLength( 1 );
				timing = JSON.parse( lines[ 0 ]!.slice( '[timing] fluid '.length ) );
			} finally { stderr.mockRestore(); }
			const sampledMs = timing.widths.reduce( ( sum: number, width: { resizeMs: number; restMs: number; measureMs: number; runtimeSheetsMs: number } ) =>
				sum + width.resizeMs + width.restMs + width.measureMs + width.runtimeSheetsMs, 0 );
			expect( sampledMs ).toBeGreaterThan( 0 );
			expect( sampledMs ).toBe( timing.totals.sampledMs );
			expect( sampledMs ).toBeLessThanOrEqual( timing.totals.totalMs );
			expect( timing.totals.totalMs ).toBeLessThanOrEqual( phaseMs );
			expect( [ ...timing.sampledWidths ].sort( ( a: number, b: number ) => a - b ) ).toEqual( result.sampledWidths );
			expect( result.sampledWidths.length ).toBeGreaterThan( 3 );
			const exported = projectInitialDocument( initial, await page.content() );
			expect( exported ).toContain( 'font-size: clamp(' );
			// A second, later refit must retain both authority and correspondence.
			await page.evaluate( () => new Promise<void>( resolve => setTimeout( () => {
				// Source scrolling/sticky-header state can change an ancestor
				// without changing the fitted title's own state.
				document.body.classList.add( 'header-affix' );
				( window as unknown as { replaceFitted: () => void } ).replaceFitted();
				resolve();
			}, 50 ) ) );
			expect( projectInitialDocument( initial, await page.content() ) ).toContain( 'font-size: clamp(' );
		} finally { await page.close(); }
	}, 20_000 );

	// One sweep (~6s). A text fitter scales a wrapper by percentage (100% at the
	// capture width) and the heading inside it is sized in em.
	it( 'learns runtime-written percentage font sizes for em-sized text', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const copy = await newPage();
		try {
			await page.setContent( `<style>body{font-size:16px}h1{font-size:4.5em;margin:0}</style>
				<div class="wrapper" style="font-size:100%"><h1>Scaled heading</h1></div>
				<script>const fit=()=>document.querySelector('.wrapper').style.fontSize=
					Math.min(100,40+innerWidth*0.05).toFixed(4)+'%';
				addEventListener('resize',fit);fit();</script>` );
			const result = await learnAndApplyFluidGeometry( page, { settleMs: 10 } );
			expect( result.applied ).toBeGreaterThan( 0 );
			await page.locator( 'script' ).evaluateAll( nodes => nodes.forEach( node => node.remove() ) );
			await copy.setContent( await page.content() );
			const sizes: number[] = [];
			for ( const width of [ 390, 768, 1440 ] ) {
				await copy.setViewportSize( { width, height: 900 } );
				sizes.push( await copy.locator( 'h1' ).evaluate( node => Number.parseFloat( getComputedStyle( node ).fontSize ) ) );
			}
			// The source renders 72px * min(100%, 40% + width * 0.05%).
			const expected = [ 390, 768, 1440 ].map( width => 72 * Math.min( 100, 40 + width * 0.05 ) / 100 );
			sizes.forEach( ( size, index ) => expect( size ).toBeCloseTo( expected[ index ]!, 0 ) );
		} finally { await page.close(); await copy.close(); }
	}, 30_000 );

	// Two real sweeps (~8s) cover initial learning and cross-route memo reuse.
	it( 'preserves integer-fitted phone titles inside headers hidden at wide widths', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const copy = await newPage();
		const memo: FluidSeriesMemo = new Map();
		try {
			for ( const route of [ 'entrypoint', 'interior' ] ) {
				await page.goto( 'about:blank' );
				await page.setContent( `<style>@media(min-width:768px){header{display:none}}</style>
					<header><span class="textFitted">Phone title</span></header><main>${ route }</main>
					<script>const fit=()=>document.querySelector('.textFitted').style.fontSize=
						Math.min(30,Math.max(20,Math.floor((innerWidth-86)/11.69)))+'px';
					addEventListener('resize',fit);fit();</script>` );
				await learnAndApplyFluidGeometry( page, { settleMs: 10, memo } );
				await page.locator( 'script' ).evaluateAll( nodes => nodes.forEach( node => node.remove() ) );
				expect( await page.locator( '.textFitted' ).getAttribute( 'style' ) ).toContain( 'round(down,' );
				await copy.setContent( await page.content() );
				const sizes: string[] = [];
				for ( const width of [ 320, 360, 390, 414, 500 ] ) {
					await copy.setViewportSize( { width, height: 900 } );
					sizes.push( await copy.locator( '.textFitted' ).evaluate( node => getComputedStyle( node ).fontSize ) );
				}
				expect( sizes, route ).toEqual( [ '20px', '23px', '26px', '28px', '30px' ] );
			}
		} finally { await page.close(); await copy.close(); }
	}, 30_000 );

	// One browser sweep (~8s) covers both disappearance and retained desktop sizing.
	it( 'learns equal-height card minima only in the wide regime', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const copy = await newPage();
		try {
			await page.setContent( `<style>
				body{margin:0}.grid{display:grid;grid-template-columns:1fr 1fr;align-items:start}
				.card{padding:10px}.content{height:120px}.tall{height:240px}
				@media(max-width:899px){.grid{grid-template-columns:1fr}}
			</style><div class="grid"><article class="card"><div class="content">Short</div></article>
			<article class="card"><div class="content tall">Tall</div></article></div>
			<script>const equalize=()=>{
				const cards=[...document.querySelectorAll('.card')];
				cards.forEach(card=>card.style.removeProperty('min-height'));
				if(innerWidth>=900){const height=Math.max(...cards.map(card=>card.clientHeight-20));
				cards.forEach(card=>card.style.minHeight=height+'px');}
			};addEventListener('resize',equalize);equalize();</script>` );
			const learner = process.env.DLA_FLUID_BASELINE ? ( await import( process.env.DLA_FLUID_BASELINE ) ).learnAndApplyFluidGeometry as typeof learnAndApplyFluidGeometry : learnAndApplyFluidGeometry;
			const result = await learner( page, { settleMs: 10 } );
			await page.locator( 'script' ).evaluateAll( nodes => nodes.forEach( node => node.remove() ) );
			const html = await page.content();
			await copy.setViewportSize( { width: 390, height: 900 } );
			await copy.setContent( html );
			const phone = await copy.locator( '.card' ).evaluateAll( nodes => nodes.map( node => ( {
				inline: ( node as HTMLElement ).style.minHeight,
				minimum: getComputedStyle( node ).minHeight,
				height: node.getBoundingClientRect().height,
				content: node.firstElementChild!.getBoundingClientRect().height,
			} ) ) );
			for ( const card of phone ) {
				expect( card.inline ).toBe( '' );
				expect( [ '0px', 'auto' ] ).toContain( card.minimum );
				expect( card.height ).toBe( card.content + 20 );
			}
			expect( result.byKind.segmented ).toBe( 2 );
			await copy.setViewportSize( { width: 1440, height: 900 } );
			expect( await copy.locator( '.card' ).evaluateAll( nodes => nodes.map( node => getComputedStyle( node ).minHeight ) ) ).toEqual( [ '240px', '240px' ] );
		} finally { await page.close(); await copy.close(); }
	}, 30_000 );

	it( 'does not refine constant pixel minima or tag non-pixel minima', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( '<div style="min-height:50vh">Native</div>' );
			expect( ( await learnAndApplyFluidGeometry( page, { settleMs: 10 } ) ).sampledWidths ).toEqual( [] );
			await page.setContent( `<div id="card">Constant</div><script>const update=()=>document.querySelector('#card').style.minHeight='200px';addEventListener('resize',update);update();</script>` );
			const result = await learnAndApplyFluidGeometry( page, { settleMs: 10 } );
			expect( result.sampledWidths ).toEqual( [] );
			expect( result.applied ).toBe( 0 );
			expect( await page.locator( '[data-blocks-engine-capture-fluid-rules]' ).count() ).toBe( 0 );
		} finally { await page.close(); }
	}, 30_000 );

	it( 'leaves important-only literal insets untagged without resizing', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const learner = process.env.DLA_FLUID_BASELINE ? ( await import( process.env.DLA_FLUID_BASELINE ) ).learnAndApplyFluidGeometry as typeof learnAndApplyFluidGeometry : learnAndApplyFluidGeometry;
		try {
			await page.setContent( '<div id="priority" style="position:absolute;inset:10px auto auto 20px!important">Priority</div>' );
			const original = await page.locator( '#priority' ).getAttribute( 'style' );
			const resize = vi.spyOn( page, 'setViewportSize' );
			const result = await learner( page, { settleMs: 10 } );
			expect( resize ).not.toHaveBeenCalled();
			expect( result ).toEqual( { applied: 0, unmodelled: 0, breakpoints: [], canvasFloor: null, byKind: {}, sampledWidths: [] } );
			expect( await page.locator( '#priority' ).getAttribute( 'style' ) ).toBe( original );
			expect( await page.locator( '[data-blocks-engine-capture-fluid-id],[data-blocks-engine-capture-fluid-segment]' ).count() ).toBe( 0 );
			if ( process.env.DLA_FLUID_EVIDENCE ) {
				mkdirSync( process.env.DLA_FLUID_EVIDENCE, { recursive: true } );
				writeFileSync( `${ process.env.DLA_FLUID_EVIDENCE }/inset-only.json`, JSON.stringify( { result, style: original, resizes: resize.mock.calls.length, viewport: page.viewportSize() }, null, 2 ) );
			}
		} finally { vi.restoreAllMocks(); await page.close(); }
	}, 30_000 );

	it( 'preserves literal measurements, normalized rest and learned output across the full geometry ladder', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const copy = await newPage();
		const learner = process.env.DLA_FLUID_BASELINE ? ( await import( process.env.DLA_FLUID_BASELINE ) ).learnAndApplyFluidGeometry as typeof learnAndApplyFluidGeometry : learnAndApplyFluidGeometry;
		try {
			await page.setContent( `<style>body{margin:0}#parent{width:80vw;height:200px}#item{position:relative}#custom{width:var(--size)}</style>
				<div id="parent"><div id="item" style="width:720px;height:80px;font-size:20px;padding-top:40px;left:144px;transform:matrix(1,0,0,1,144,0)">Geometry</div></div>
				<div id="inset" style="position:absolute;inset:10px auto auto 20px">Inset</div>
				<div id="literal" style="position:absolute;width:.5px;height:12px!important;FONT-SIZE:20px;--literal:4px!important;inset:2px auto auto 3px!important;transform:translateX(7px)!important">Literal</div>
				<h1 id="island" style="font-size:20px">Narrow island</h1><div id="custom" style="--size:432px">Custom</div>
				<div id="malformed-inset" style="position:absolute;width:720px;inset:10px auto auto 20px garbage">Malformed</div>
				<div id="duplicate-priority" style="position:absolute;inset:10px auto auto 20px!important;inset:72px auto auto 144px">Duplicate priority</div>
				<div id="duplicate-complete" style="position:absolute;inset:36px auto auto 72px;inset:30px auto auto 40px">Duplicate complete</div>
				<script>const update=()=>{
					let item=document.querySelector('#item');if(innerWidth===783&&!item.hasAttribute('data-replaced')){const next=item.cloneNode(true);next.setAttribute('data-replaced','');item.replaceWith(next);item=next;}
					item.style.width=innerWidth/2+'px';item.style.height=innerWidth/10+'px';item.style.fontSize=Math.min(40,Math.max(20,innerWidth/40))+'px';item.style.paddingTop=innerWidth/20+5+'px';item.style.left=innerWidth/10+'px';item.style.transform='matrix(1,0,0,1,'+innerWidth/10+',0)';
					document.querySelector('#inset').style.inset=innerWidth/20+'px auto auto '+innerWidth/10+'px';
					document.querySelector('#island').style.fontSize=innerWidth>=775&&innerWidth<799?'100px':'20px';
					document.querySelector('#custom').style.setProperty('--size',innerWidth<800?'calc(20px + 2vw)':innerWidth*.3+'px');
					document.querySelector('#malformed-inset').setAttribute('style','position:absolute;width:'+innerWidth/2+'px;inset:10px auto auto 20px garbage');
					document.querySelector('#duplicate-priority').setAttribute('style','position:absolute;inset:10px auto auto 20px!important;inset:'+innerWidth/20+'px auto auto '+innerWidth/10+'px');
					document.querySelector('#duplicate-complete').setAttribute('style','position:absolute;inset:'+innerWidth/40+'px auto auto '+innerWidth/20+'px;inset:30px auto auto 40px');
				};addEventListener('resize',update);update();</script>` );
			// Observe the actual renderer snapshot bytes without moving rest polling
			// to Node or storing instrumentation on the source's window.
			const rest = await page.evaluateHandle( () => {
				const serialize = JSON.stringify;
				// Rest serializes one 9-field row per tagged element; keep the latest
				// row per element for each width the sweep rested at.
				const snapshots: { width: number; rows: Record< string, string > }[] = [];
				JSON.stringify = ( value, replacer, space ) => {
					const json: string = Reflect.apply( serialize, JSON, [ value, replacer, space ] );
					if ( Array.isArray( value ) && value.length === 9 && typeof value[ 0 ] === 'string' && value[ 0 ].startsWith( 'desktop-' ) ) {
						let current = snapshots.at( -1 );
						if ( current?.width !== innerWidth ) snapshots.push( current = { width: innerWidth, rows: {} } );
						current.rows[ value[ 0 ] ] = json;
					}
					return json;
				};
				return { read: () => snapshots, cleanup: () => { JSON.stringify = serialize; } };
			} );
			const measurements: unknown[] = [];
			let rendererEvaluations = 0;
			const handles = { created: 0, disposed: 0 };
			const record = ( result: unknown ) => {
				// The measurement collector returns facts; Node interprets them as the learner does.
				if ( Array.isArray( result ) && result.length && result.every( entry => entry && typeof entry === 'object' && 'literal' in entry && 'parent' in entry && 'relative' in entry ) ) {
					measurements.push( ( result as FluidMeasurementFacts[] ).map( facts => fluidMeasurement( facts, MEASURED_PROPERTIES ) ) );
				}
			};
			const evaluate = page.evaluate.bind( page );
			const evaluateHandle = page.evaluateHandle.bind( page );
			vi.spyOn( page, 'evaluate' ).mockImplementation( async ( callback, arg ) => { rendererEvaluations++; const result = await evaluate( callback, arg ); record( result ); return result; } );
			vi.spyOn( page, 'evaluateHandle' ).mockImplementation( async ( callback, arg ) => {
				const handle = await evaluateHandle( callback, arg );
				handles.created++;
				const evaluate = handle.evaluate.bind( handle );
				vi.spyOn( handle, 'evaluate' ).mockImplementation( async ( callback, arg ) => { rendererEvaluations++; const result = await evaluate( callback, arg ); record( result ); return result; } );
				const dispose = handle.dispose.bind( handle );
				vi.spyOn( handle, 'dispose' ).mockImplementation( async () => { await dispose(); handles.disposed++; } );
				return handle;
			} );
			const widths: number[] = [];
			const result = await learner( page, { document: 'desktop', settleMs: 10, learnRelativeOffsets: true, onProgress: width => widths.push( width ) } );
			const learningEvaluations = rendererEvaluations;
			const snapshots = await rest.evaluate( state => state.read() );
			await rest.evaluate( state => state.cleanup() ); await rest.dispose();
			// The probe widths come first, then the rest of the coarse widths; each
			// later round bisects the intervals some series leaves unexplained:
			// the tablet-band switches and the font-size clamp past 1440. Only
			// 1280 sits inside straight runs of every series and is skipped.
			const LADDER_ORDER = [ 390, 768, 1920, 600, 1024, 1440, 320, 360, 414, 500, 900, 1536, 801, 1200, 1840, 783, 775, 791, 769, 799, 800 ];
			expect( widths ).toEqual( LADDER_ORDER );
			expect( result.sampledWidths ).toEqual( [ ...LADDER_ORDER ].sort( ( a, b ) => a - b ) );
			expect( measurements ).toHaveLength( LADDER_ORDER.length );
			expect( snapshots.map( snapshot => snapshot.width ) ).toEqual( [ ...LADDER_ORDER, 1440 ] );
			const first = measurements[ 0 ] as Array<{ id: string; values: Record<string, number | null> }>;
			expect( first.find( entry => entry.id === 'desktop-2' )!.values ).toMatchObject( { width: null, height: 12, 'font-size': null, 'transform-x': null, 'inset-top': null, '--literal': 4 } );
			expect( first.find( entry => entry.id === 'desktop-5' )!.values ).toMatchObject( { width: 195, 'inset-top': null, 'inset-left': null } );
			// Both legacy inset readers require a complete literal declaration:
			// skip the important prefix, but keep the first complete duplicate.
			expect( first.find( entry => entry.id === 'desktop-6' )!.values ).toMatchObject( { 'inset-top': 19.5, 'inset-left': 39 } );
			expect( first.find( entry => entry.id === 'desktop-7' )!.values ).toMatchObject( { 'inset-top': 9.75, 'inset-left': 19.5 } );
			const literalRest = JSON.parse( snapshots[ 0 ]!.rows[ 'desktop-2' ]! );
			expect( literalRest[ 1 ].slice( 0, 3 ) ).toEqual( [ 0.5, 12, 20 ] );
			expect( page.viewportSize() ).toEqual( { width: 1440, height: 900 } );
			expect( handles ).toEqual( { created: 1, disposed: 1 } );
			expect( await page.locator( '[data-blocks-engine-capture-fluid-id]' ).count() ).toBe( 0 );
			expect( await page.locator( '#item[data-replaced]' ).count() ).toBe( 1 );
			const css = await page.locator( 'style[data-blocks-engine-capture-fluid-rules]' ).allTextContents();
			await page.locator( 'script' ).evaluateAll( nodes => nodes.forEach( node => node.remove() ) );
			const html = await page.content(); await copy.setContent( html );
			const geometry: unknown[] = [];
			for ( const width of [ ...DEFAULT_SWEEP_WIDTHS, 786 ] ) {
				await copy.setViewportSize( { width, height: 900 } );
				geometry.push( await copy.locator( '#item,#inset,#literal,#island,#custom,#malformed-inset,#duplicate-priority,#duplicate-complete' ).evaluateAll( nodes => nodes.map( node => {
					const rect = node.getBoundingClientRect(), style = getComputedStyle( node );
					return { id: node.id, x: rect.x, y: rect.y, width: rect.width, height: rect.height, fontSize: style.fontSize, paddingTop: style.paddingTop, transform: style.transform };
				} ) ) );
			}
			expect( await copy.locator( '#island' ).evaluate( node => getComputedStyle( node ).fontSize ) ).toBe( '100px' );
			if ( process.env.DLA_FLUID_EVIDENCE ) {
				mkdirSync( process.env.DLA_FLUID_EVIDENCE, { recursive: true } );
				writeFileSync( `${ process.env.DLA_FLUID_EVIDENCE }/geometry.json`, JSON.stringify( { widths, learningEvaluations, handles, measurements, snapshots, result, css, html, geometry }, null, 2 ) );
			}
		} finally { vi.restoreAllMocks(); await page.close(); await copy.close(); }
	}, 60_000 );

	it.for( [ false, true ] )( 'preserves non-relative left declarations with relative-offset learning (other geometry: %s)', { timeout: 20_000 }, async (otherGeometry, { newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( `<style>body{margin:0}#containing{position:relative;width:80vw}#immediate{width:20vw}</style>
				<div id="containing"><div id="immediate">${ [ 'static', 'absolute', 'fixed', 'sticky' ].map( position =>
					`<div id="${ position }" style="position:${ position };left:144px${ otherGeometry ? ';width:720px' : '' }">${ position }</div>` ).join( '' ) }</div></div>
				<script>const update=()=>document.querySelectorAll('#immediate > div').forEach(node=>{node.style.left=innerWidth/10+'px';${ otherGeometry ? "node.style.width=innerWidth/2+'px';" : '' }});addEventListener('resize',update);update();</script>` );
			const resize = vi.spyOn( page, 'setViewportSize' );
			expect( await page.locator( '#absolute' ).evaluate( node => ( node as HTMLElement ).offsetParent?.id ) ).toBe( 'containing' );
			await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 30, learnRelativeOffsets: true } );
			for ( const position of [ 'static', 'absolute', 'fixed', 'sticky' ] )
				expect( await page.locator( `#${ position }` ).evaluate( node => ( node as HTMLElement ).style.left ) ).toBe( '144px' );
			if ( ! otherGeometry ) expect( resize ).not.toHaveBeenCalled();
		} finally { await page.close(); }
	} );

	it( 'reaches rest at every width when a script animates an element forever', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			// #spinner is rewritten every frame (a perpetual animation): it can never be
			// quiet, so it must not hold every width to the full rest deadline.
			await page.setContent( `<div id="box" style="width:720px">Box</div><div id="spinner" style="transform:translate3d(0px, 0px, 0px)">Spin</div>
				<script>const update=()=>{document.querySelector('#box').style.width=innerWidth/2+'px'};addEventListener('resize',update);update();
				let turn=0;const spin=()=>{turn=(turn+3)%360;document.querySelector('#spinner').style.transform='translate3d('+turn+'px, 0px, 0px)';requestAnimationFrame(spin)};spin();</script>` );
			const widths = [ 390, 768, 1024, 1440 ];
			const started = Date.now();
			const result = await learnAndApplyFluidGeometry( page, { widths, settleMs: 30 } );
			const elapsed = Date.now() - started;
			expect( result.applied ).toBeGreaterThan( 0 );
			// Before: every width spent its whole rest deadline (settleMs + 3.5 s), at least 14 s
			// for these four widths. Movers are classified once and excluded, so each later
			// width only needs its own quiet window.
			expect( elapsed ).toBeLessThan( widths.length * 3_500 * 0.6 );
		} finally { await page.close(); }
	}, 40_000 );

	it( 'rejects sparse relative-left fits when authored media changes position during the sweep', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const copy = await newPage();
		try {
			await page.setContent( `<style>body{margin:0}.item{position:relative;height:20px}#authored{left:10vw}@media(min-width:600px) and (max-width:700px){.item{position:static}}@media(max-width:599px){#authored{left:20vw}}</style>
				<div id="runtime" class="item" style="width:720px;left:360px">Runtime</div><div id="authored" class="item" style="width:720px">Authored</div>
				<script>const update=()=>{document.querySelectorAll('.item').forEach(node=>node.style.width=innerWidth/2+'px');document.querySelector('#runtime').style.left=innerWidth/4+'px'};addEventListener('resize',update);update();</script>` );
			await learnAndApplyFluidGeometry( page, { widths: [ 390, 601, 768, 1024, 1440 ], settleMs: 30, learnRelativeOffsets: true } );
			expect( await page.locator( '#runtime' ).evaluate( node => ( node as HTMLElement ).style.left ) ).toBe( '360px' );
			expect( await page.locator( '#authored' ).evaluate( node => ( node as HTMLElement ).style.left ) ).toBe( '' );
			await page.locator( 'script' ).evaluateAll( nodes => nodes.forEach( node => node.remove() ) );
			await copy.setContent( await page.content() );
			for ( const width of [ 390, 601, 768, 1024, 1440 ] ) {
				await copy.setViewportSize( { width, height: 900 } );
				const geometry = await copy.locator( '#authored' ).evaluate( node => ( { position: getComputedStyle( node ).position, x: node.getBoundingClientRect().x } ) );
				expect( geometry.position ).toBe( width === 601 ? 'static' : 'relative' );
				expect( geometry.x ).toBeCloseTo( width === 601 ? 0 : width * ( width === 390 ? 0.2 : 0.1 ), 1 );
			}
		} finally { await page.close(); await copy.close(); }
	}, 20_000 );

	it( 'verifies relative-left container fits against horizontal position rather than unchanged element width', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const reference = await newPage(), copy = await newPage();
		const html = `<style>body{margin:0}#parent{width:50vw;padding:40px}#item{position:relative;width:60px;height:20px}</style><div id="parent"><div id="item" style="left:400px">Offset</div></div>
			<script>const update=()=>document.querySelector('#item').style.left=document.querySelector('#parent').clientWidth/2+'px';addEventListener('resize',update);update();</script>`;
		try {
			await page.setContent( html ); await reference.setContent( html );
			await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 30, learnRelativeOffsets: true } );
			expect( await page.locator( '#item' ).evaluate( node => ( node as HTMLElement ).style.left ) ).not.toContain( '%' );
			await page.locator( 'script' ).evaluateAll( nodes => nodes.forEach( node => node.remove() ) );
			await copy.setContent( await page.content() );
			for ( const width of [ 390, 768, 1440 ] ) {
				await reference.setViewportSize( { width, height: 900 } );
				// Resize dispatch is asynchronous; a fixed sleep can sample the
				// previous width under load instead of the runtime's settled offset.
				await reference.waitForFunction( () => {
					const item = document.querySelector<HTMLElement>( '#item' )!;
					return parseFloat( item.style.left ) === document.querySelector( '#parent' )!.clientWidth / 2;
				} );
				await copy.setViewportSize( { width, height: 900 } );
				expect( await copy.locator( '#item' ).boundingBox() ).toEqual( await reference.locator( '#item' ).boundingBox() );
			}
		} finally { await page.close(); await reference.close(); await copy.close(); }
	}, 20_000 );

	it( 'verifies segmented relative-left rules at the original phase and every bounded width', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const reference = await newPage(), copy = await newPage();
		const html = `<style>body{margin:0}.track{width:300vw}.slide{position:relative;float:left;width:100vw;height:30px}.slide:not(.active){opacity:0}</style><div class="track">${ [ 0, 1, 2 ].map( index => `<div class="slide ${ index === 2 ? 'active' : '' }" data-phase="${ index }" style="left:${ -index * 1440 }px">Phase ${ index }</div>` ).join( '' ) }</div>
			<script>const update=()=>document.querySelectorAll('.slide').forEach((node,index)=>node.style.left=(-index*innerWidth*(innerWidth<=768?1:0.5))+'px');addEventListener('resize',update);update();</script>`;
		try {
			await page.setContent( html ); await reference.setContent( html );
			const originalBox = await page.locator( '.active' ).boundingBox();
			await learnAndApplyFluidGeometry( page, { widths: [ 390, 601, 768, 769, 1024, 1440 ], settleMs: 30, learnRelativeOffsets: true } );
			const learnedBox = ( await page.locator( '.active' ).boundingBox() )!;
			expect( { ...learnedBox, x: originalBox!.x } ).toEqual( originalBox );
			expect( Math.abs( learnedBox.x - originalBox!.x ) ).toBeLessThanOrEqual( 2 );
			await page.locator( 'script' ).evaluateAll( nodes => nodes.forEach( node => node.remove() ) );
			await copy.setContent( await page.content() );
			for ( const width of [ 390, 601, 768, 769, 1024, 1440 ] ) {
				await reference.setViewportSize( { width, height: 900 } );
				// Resize dispatch is asynchronous; a fixed sleep can sample the previous
				// width's offsets under load instead of the runtime's settled ones.
				await reference.waitForFunction( () => parseFloat( document.querySelector<HTMLElement>( '.active' )!.style.left ) === -2 * innerWidth * ( innerWidth <= 768 ? 1 : 0.5 ) );
				await copy.setViewportSize( { width, height: 900 } );
				expect( await copy.locator( '.active' ).getAttribute( 'data-phase' ) ).toBe( '2' );
				const actual = ( await copy.locator( '.active' ).boundingBox() )!;
				const expected = ( await reference.locator( '.active' ).boundingBox() )!;
				expect( { ...actual, x: expected.x }, `phase dimensions at ${ width }px` ).toEqual( expected );
				expect( Math.abs( actual.x - expected.x ), `phase offset at ${ width }px` ).toBeLessThanOrEqual( 2 );
			}
		} finally { await page.close(); await reference.close(); await copy.close(); }
	}, 20_000 );

	it.for( [ false, true ] )( 'restores baseline source geometry and viewport around ordered preparation callbacks (reject: %s)', { timeout: 20_000 }, async (reject, { newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( `<div id="item" style="position:relative;width:720px!important;left:144px"></div><div id="untagged"></div>
				<script>addEventListener('resize',()=>{document.querySelector('#item').style.setProperty('width',innerWidth/2+'px','important');document.querySelector('#item').style.left=innerWidth/10+'px';document.querySelector('#untagged').style.height=innerWidth/3+'px'});</script>` );
			// Let the new page's initial resize finish before establishing the fixture baseline.
			await page.waitForTimeout( 50 );
			await page.locator( '#untagged' ).evaluate( node => node.removeAttribute( 'style' ) );
			expect( await page.locator( '#untagged' ).getAttribute( 'style' ) ).toBeNull();
			const declaredGeometry = () => page.locator( '#item' ).evaluate( node => {
				const style = ( node as HTMLElement ).style;
				return { position: style.position, width: style.width, widthPriority: style.getPropertyPriority( 'width' ), left: style.left };
			} );
			const initialStyle = await declaredGeometry();
			const order: string[] = [];
			const learning = learnAndApplyFluidGeometry( page, {
				widths: [ 390, 768 ], settleMs: 30, learnRelativeOffsets: true,
				prepareViewport: async current => {
					const width = current.viewportSize()!.width;
					expect( await current.locator( '#item' ).evaluate( node => node.getBoundingClientRect().width ) ).toBe( width / 2 );
					order.push( `prepare:${ width }` );
					if ( reject && width === 768 ) throw new Error( 'Preparation rejected' );
				},
				onProgress: width => { order.push( `sample:${ width }` ); },
			} );
			if ( reject ) await expect( learning ).rejects.toThrow( 'Preparation rejected' );
			else await learning;
			expect( order ).toEqual( reject ? [ 'prepare:390', 'sample:390', 'prepare:768' ] : [ 'prepare:390', 'sample:390', 'prepare:768', 'sample:768' ] );
			expect( page.viewportSize() ).toEqual( { width: 1440, height: 900 } );
			expect( await page.locator( '#untagged' ).getAttribute( 'style' ) ).toBeNull();
			expect( await page.locator( '[data-blocks-engine-capture-fluid-id]' ).count() ).toBe( 0 );
			if ( reject ) {
				expect( await declaredGeometry() ).toEqual( initialStyle );
				expect( await page.locator( '[data-blocks-engine-capture-fluid-segment],style[data-blocks-engine-capture-fluid-rules]' ).count() ).toBe( 0 );
			}
		} finally { await page.close(); }
	} );

	it( 'preserves fractional constant typography through learning and static serialization', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const copy = await newPage();
		try {
			await page.setContent( '<p id="copy" style="font-family:serif;font-size:17.94px;line-height:1.2">A long editorial text run must keep its original subpixel font metrics.</p>' );
			const measure = async ( target: typeof page ) => target.locator( '#copy' ).evaluate( element => {
				const style = getComputedStyle( element );
				const canvas = document.createElement( 'canvas' ).getContext( '2d' )!;
				canvas.font = `${ style.fontSize } ${ style.fontFamily }`;
				return { fontSize: style.fontSize, lineHeight: style.lineHeight, advance: canvas.measureText( element.textContent! ).width };
			} );
			const before = await measure( page );
			await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 50 } );
			await copy.setContent( await page.content() );
			for ( const width of [ 390, 768, 1440 ] ) {
				await copy.setViewportSize( { width, height: 900 } );
				expect( await measure( copy ) ).toEqual( before );
			}
		} finally { await page.close(); await copy.close(); }
	} );

	it( 'preserves minimum sizing and blank paragraph typography without a width sweep', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( `<p id="blank" style="font-size:12px;line-height:normal;margin:0;min-height:14px"><br></p>
				<div style="min-width:100px;max-width:500px;min-height:20px"></div>
				<div style="width:50%;height:auto"></div>` );
			const original = await page.locator( '#blank' ).getAttribute( 'style' );
			const originalHeight = await page.locator( '#blank' ).evaluate( element => element.getBoundingClientRect().height );
			const resize = vi.spyOn( page, 'setViewportSize' );
			const result = await learnAndApplyFluidGeometry( page, { settleMs: 10 } );
			expect( resize ).not.toHaveBeenCalled();
			expect( result.applied ).toBe( 0 );
			expect( await page.locator( '#blank' ).getAttribute( 'style' ) ).toBe( original );
			expect( await page.locator( '#blank' ).evaluate( element => element.getBoundingClientRect().height ) ).toBe( originalHeight );
		} finally {
			await page.close();
		}
	} );

	it( 'neither counts nor sweeps for a non-pixel custom property beside pixel geometry', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			// `--edge` and `--tint` are never pixels at any width; they are observed only
			// because they share an inline style with the pixel `--inset` and `width`.
			await page.setContent( '<div id="tile" style="width:200px;--inset:8px;--edge:auto;--tint:rgb(1, 2, 3)">Tile</div>' );
			const result = await learnAndApplyFluidGeometry( page, { settleMs: 10 } );
			expect( result.sampledWidths ).toEqual( [ 390, 768, 1920 ] );
			expect( result.byKind ).toEqual( { constant: 2 } );
			expect( result.unmodelled ).toBe( 0 );
			expect( await page.locator( '#tile' ).evaluate( element => [ element.style.width, element.style.getPropertyValue( '--inset' ) ] ) ).toEqual( [ '200px', '8px' ] );
		} finally { await page.close(); }
	}, 30_000 );

	it( 'still learns runtime-sized text, generated glyphs, and explicit blank spacers', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( `<style>#glyph::before{content:'★'}</style>
				<p id="text" style="font-size:18px">Text<br></p>
				<p id="glyph" style="font-size:18px"><br></p>
				<p id="spacer" style="width:720px"><br></p>
				<script>function update(){
					document.getElementById('text').style.fontSize = innerWidth / 80 + 'px';
					document.getElementById('glyph').style.fontSize = innerWidth / 80 + 'px';
					document.getElementById('spacer').style.width = innerWidth / 2 + 'px';
				} addEventListener('resize',update);update();</script>` );
			const result = await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 50 } );
			expect( result.applied ).toBeGreaterThanOrEqual( 3 );
			for ( const id of [ 'text', 'glyph' ] ) {
				expect( await page.locator( `#${ id }` ).getAttribute( 'style' ) ).toContain( 'vw' );
			}
			expect( await page.locator( '#spacer' ).getAttribute( 'style' ) ).toMatch( /(?:50vw|100%)/ );
		} finally {
			await page.close();
		}
	} );

	it( 'never learns a top offset: anchor targets move with their section instead', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `
			<section id="feature-section" style="position:relative;height:400px"><span id="features" data-blocks-engine-capture-anchor-target="features" data-blocks-engine-capture-anchor-source-id="feature-section" style="position:absolute;width:0;height:0"></span></section>
			<div id="ordinary" style="position:absolute;top:144px;width:100px;height:100px"></div>
		` );

		await learnAndApplyFluidGeometry( page, {
			widths: [ 768, 1024, 1280, 1440, 1920 ],
			settleMs: 50,
		} );

		expect( await page.locator( '#features' ).getAttribute( 'style' ) ).not.toContain( 'top' );
		expect( await page.locator( '#ordinary' ).getAttribute( 'style' ) ).toContain( 'top:144px' );
		await page.close();
	} );

	it( 'keeps container-derived heights definite after runtime removal', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `
			<div id="runtime-parent"><div id="canvas" style="height:720px"></div></div>
			<script>
				const update = () => {
					const height = innerWidth * 0.5;
					document.querySelector('#runtime-parent').style.height = height + 'px';
					document.querySelector('#canvas').style.height = height + 'px';
				};
				addEventListener('resize', update);
				update();
			</script>
		` );

		await learnAndApplyFluidGeometry( page, {
			widths: [ 768, 1024, 1280, 1440, 1920 ],
			settleMs: 50,
		} );

		expect( await page.locator( '#canvas' ).getAttribute( 'style' ) ).toContain( 'height: 50vw' );
		await page.locator( '#runtime-parent' ).evaluate( ( element ) => {
			element.style.height = 'auto';
		} );
		expect( await page.locator( '#canvas' ).evaluate( ( element ) => element.getBoundingClientRect().height ) ).toBeGreaterThan( 1 );
		await page.close();
	} );

	it( 'never collapses a shrink-to-fit tile and follows sampled sizes when its container fit cannot be verified', async ({ newPage }) => {
		// One shrink-to-fit fixture verifies both the rejected percentage and
		// preservation of each observed size after runtime removal.
		const sizes: Record< number, [ number, number ] > = {
			390: [ 390, 900 ], 600: [ 600, 900 ], 768: [ 768, 582 ], 1024: [ 447, 789 ],
			1280: [ 558, 761 ], 1440: [ 628, 744 ], 1920: [ 698, 726 ],
		};
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `
			<div style="position:relative">
				<div id="item" style="position:absolute;top:0;left:0"><div id="shrink">
					<div id="tile" style="height:744px;width:628px;margin:0px"></div>
				</div></div>
			</div>
			<script>
				const sizes = ${ JSON.stringify( sizes ) };
				const update = () => {
					const [ width, height ] = sizes[ innerWidth ] ?? sizes[ 1440 ];
					document.getElementById( 'tile' ).style.width = width + 'px';
					document.getElementById( 'tile' ).style.height = height + 'px';
				};
				addEventListener( 'resize', update );
				update();
			</script>
		` );

		const result = await learnAndApplyFluidGeometry( page, {
			widths: Object.keys( sizes ).map( Number ),
			settleMs: 50,
		} );
		expect( await page.locator( '#tile' ).getAttribute( 'style' ) ).not.toContain( '100%' );
		const captureBox = await page.locator( '#tile' ).boundingBox();
		expect( Math.abs( captureBox!.width - 628 ) ).toBeLessThanOrEqual( 2 );
		expect( Math.abs( captureBox!.height - 744 ) ).toBeLessThanOrEqual( 2 );

		// Serialize and reload without the runtime, as the exported copy does.
		const html = await page.evaluate( () => {
			document.querySelectorAll( 'script' ).forEach( ( script ) => script.remove() );
			return document.documentElement.outerHTML;
		} );
		const copy = await newPage( { viewport: { width: 1440, height: 900 } } );
		await copy.setContent( html );
		for ( const [ width, [ expectedWidth, expectedHeight ] ] of Object.entries( sizes ) ) {
			await copy.setViewportSize( { width: Number( width ), height: 900 } );
			const box = await copy.locator( '#tile' ).boundingBox();
			expect( Math.abs( box!.width - expectedWidth ), `width at ${ width }` ).toBeLessThanOrEqual( 2 );
			expect( Math.abs( box!.height - expectedHeight ), `height at ${ width }` ).toBeLessThanOrEqual( 2 );
		}
		// Between samples the width follows the fitted rule, not the capture width.
		await copy.setViewportSize( { width: 1100, height: 900 } );
		expect( Math.round( ( await copy.locator( '#tile' ).boundingBox() )!.width ) ).toBe( 480 );
		expect( result.unmodelled ).toBe( 0 );
		await copy.close();
		await page.close();
	}, 20_000 );

	it( 'keeps a gallery image fluid through a zero-width picture parent', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `
			<div id="item" style="width:412px;height:412px"><picture><img id="image" style="width:412px;height:412px"></picture></div>
			<script>
				const sizes = { 390:294, 600:287, 768:281 };
				const update = () => {
					const size = sizes[innerWidth] ?? Math.round(innerWidth * 0.3 - 20);
					for (const id of ['item', 'image']) {
						const element = document.getElementById(id);
						element.style.width = size + 'px';
						element.style.height = size + 'px';
					}
				};
				addEventListener('resize', update);
				update();
			</script>
		` );
		await learnAndApplyFluidGeometry( page, { settleMs: 30 } );
		const html = await page.evaluate( () => {
			document.querySelectorAll( 'script' ).forEach( ( script ) => script.remove() );
			return document.documentElement.outerHTML;
		} );
		const copy = await newPage( { viewport: { width: 1440, height: 900 } } );
		await copy.setContent( html );
		for ( const [ width, expected ] of [ [ 390, 294 ], [ 768, 281 ], [ 1440, 412 ], [ 1600, 460 ], [ 1728, 498 ] ] ) {
			await copy.setViewportSize( { width, height: 900 } );
			const box = await copy.locator( '#image' ).boundingBox();
			expect( Math.abs( box!.width - expected ), `image at ${ width }` ).toBeLessThanOrEqual( 2 );
		}
		await copy.close();
		await page.close();
	}, 30_000 );

	it( 'retains gallery grid positions written as absolute inset coordinates', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `
			<div style="position:relative"><div id="first" style="position:absolute;inset:0px auto auto 0px;width:412px;height:412px"></div>
			<div id="second" style="position:absolute;inset:0px auto auto 442px;width:412px;height:412px"></div>
			<div id="third" style="position:absolute;inset:442px auto auto 442px;width:412px;height:412px"></div></div>
			<script>
				const narrow = { 390: [294, 324], 600: [287, 317], 768: [281, 311] };
				const update = () => {
					const [tile, step] = narrow[innerWidth] ?? [Math.round(innerWidth * .3 - 20), Math.round(innerWidth * .3 + 10)];
					for (const [id, top, left] of [['first', 0, 0], ['second', 0, step], ['third', step, step]]) {
						const el = document.getElementById(id);
						el.style.inset = top + 'px auto auto ' + left + 'px';
						el.style.width = tile + 'px';
						el.style.height = tile + 'px';
					}
				};
				addEventListener('resize', update);
				update();
			</script>
		` );
		await learnAndApplyFluidGeometry( page, { settleMs: 30 } );
		const html = await page.evaluate( () => {
			document.querySelectorAll( 'script' ).forEach( ( script ) => script.remove() );
			return document.documentElement.outerHTML;
		} );
		const copy = await newPage( { viewport: { width: 1440, height: 900 } } );
		await copy.setContent( html );
		for ( const [ width, step ] of [ [ 390, 324 ], [ 768, 311 ], [ 1440, 442 ], [ 1600, 490 ], [ 1728, 528 ] ] ) {
			await copy.setViewportSize( { width, height: 900 } );
			const first = await copy.locator( '#first' ).boundingBox();
			const second = await copy.locator( '#second' ).boundingBox();
			const third = await copy.locator( '#third' ).boundingBox();
			expect( Math.abs( second!.x - first!.x - step ), `column at ${ width }` ).toBeLessThanOrEqual( 2 );
			expect( Math.abs( third!.y - first!.y - step ), `row at ${ width }` ).toBeLessThanOrEqual( 2 );
		}
		await copy.close();
		await page.close();
	}, 30_000 );

	it( 'keeps a fluid tile wrapper sized when its intermediate parent shrink-wraps it', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 980, height: 900 } } );
		await page.setContent( `
			<div style="position:relative;width:100vw">
				<div id="item" style="position:absolute;top:0;left:0;width:253px;height:253px">
					<div id="shrink"><div id="wrapper" style="width:253px;height:253px">
						<div id="tile" style="width:253px;height:253px"></div>
					</div></div>
				</div>
			</div>
			<script>
				const update = () => {
					const width = Math.max(253, Math.round(innerWidth / 3 - 73));
					for (const id of ['item', 'wrapper', 'tile']) {
						const element = document.getElementById(id);
						element.style.width = width + 'px';
						element.style.height = width + 'px';
					}
				};
				addEventListener('resize', update);
				update();
			</script>
		` );
		await learnAndApplyFluidGeometry( page, { settleMs: 30 } );
		const html = await page.evaluate( () => {
			document.querySelectorAll( 'script' ).forEach( ( script ) => script.remove() );
			return document.documentElement.outerHTML;
		} );
		const copy = await newPage( { viewport: { width: 980, height: 900 } } );
		await copy.setContent( html );
		for ( const [ width, expected ] of [ [ 390, 253 ], [ 768, 253 ], [ 1440, 407 ], [ 1600, 460 ], [ 1728, 503 ] ] ) {
			await copy.setViewportSize( { width, height: 900 } );
			for ( const id of [ 'item', 'wrapper', 'tile' ] ) {
				const box = await copy.locator( `#${ id }` ).boundingBox();
				expect( Math.abs( box!.width - expected ), `${ id } at ${ width }` ).toBeLessThanOrEqual( 2 );
			}
		}
		await copy.close();
		await page.close();
	}, 30_000 );

	it( 'preserves responsive wrapper reflow across desktop regimes', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `
			<div id="wrapper" style="width:321px;height:180px"><img src="about:blank" style="display:block;width:100%;height:100%"></div>
			<script>
				const update = () => {
					const width = innerWidth >= 1600 ? 358 : 321;
					document.getElementById('wrapper').style.width = width + 'px';
				};
				addEventListener('resize', update);
				update();
			</script>
		` );

		await learnAndApplyFluidGeometry( page, {
			widths: [ 390, 600, 768, 1024, 1280, 1440, 1600, 1680, 1840, 1920 ],
			settleMs: 50,
		} );
		const html = await page.evaluate( () => {
			document.querySelectorAll( 'script' ).forEach( ( script ) => script.remove() );
			return document.documentElement.outerHTML;
		} );
		const copy = await newPage( { viewport: { width: 1440, height: 900 } } );
		await copy.setContent( html );
		for ( const [ width, expected ] of [ [ 1440, 321 ], [ 1600, 358 ], [ 1680, 358 ], [ 1728, 358 ] ] as const ) {
			await copy.setViewportSize( { width, height: 900 } );
			const box = await copy.locator( '#wrapper' ).boundingBox();
			expect( Math.abs( ( box?.width ?? 0 ) - expected ), `wrapper width at ${ width }` ).toBeLessThanOrEqual( 2 );
		}
		await copy.close();
		await page.close();
	}, 30_000 );

	it( 'learns runtime-written fluid font sizes', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `
			<h1 id="portfolio" style="font-size: 10px">PORTFOLIO</h1>
			<script>
				const update = () => document.querySelector('#portfolio').style.fontSize = (innerWidth * 0.233) + 'px';
				addEventListener('resize', update);
				update();
			</script>
		` );

		await learnAndApplyFluidGeometry( page, {
			widths: [ 768, 1024, 1280, 1440, 1920 ],
			settleMs: 50,
		} );

		expect( await page.locator( '#portfolio' ).getAttribute( 'style' ) ).toContain( 'font-size: 23.3vw' );
		await page.evaluate( () => {
			setTimeout( () => {
				document.querySelector< HTMLElement >( '#portfolio' )!.style.fontSize = '336.6px';
			}, 10 );
		} );
		await page.waitForTimeout( 40 );
		expect( await page.locator( '#portfolio' ).getAttribute( 'style' ) ).toContain( 'font-size: 23.3vw' );
		await page.close();
	} );

	// Three local routes (~5s): overlap two sweeps, then check serial equivalence.
	it( 'shares an in-flight sweep through the public memo interface', async ({ newPage }) => {
		const memo: FluidSeriesMemo = new Map();
		const pages = await Promise.all( Array.from( { length: 3 }, () => newPage( { viewport: { width: 1440, height: 900 } } ) ) );
		try {
			await Promise.all( pages.map( page => page.setContent( `
				<section id="banner" style="font-size:10px">Banner</section>
				<script>
					const update = () => document.querySelector('#banner').style.fontSize = innerWidth * 0.02 + 'px';
					addEventListener('resize', update); update();
				</script>` ) ) );
			const results = await Promise.all( pages.slice( 0, 2 ).map( page => learnAndApplyFluidGeometry( page, { memo } ) ) );
			const serial = await learnAndApplyFluidGeometry( pages[ 2 ]!, { memo } );
			expect( results.map( result => result.sampledWidths.length ).sort( ( a, b ) => a - b )[ 0 ] ).toBe( 3 );
			expect( results.filter( result => result.sampledWidths.length > 3 ) ).toHaveLength( 1 );
			for ( const result of results ) expect( { ...result, sampledWidths: serial.sampledWidths } ).toEqual( serial );
			const html = await Promise.all( pages.map( page => page.content() ) );
			expect( html[ 0 ] ).toBe( html[ 2 ] );
			expect( html[ 1 ] ).toBe( html[ 2 ] );
		} finally { await Promise.all( pages.map( page => page.close() ) ); }
	}, 60_000 );

	it( 'reuses a swept series on a later route only when its element answers the probe widths identically', async ({ newPage }) => {
		// A script-sized banner repeats on every route; the article beside it differs.
		const route = ( ratio: number, article: string ) => `
			<section id="banner" style="height: 10px"></section><article><p>${ article }</p></article>
			<script>
				const update = () => document.querySelector('#banner').style.height = (innerWidth * ${ ratio }) + 'px';
				addEventListener('resize', update);
				update();
			</script>`;
		const memo: FluidSeriesMemo = new Map();
		const learned: Array< [ number, string | null ] > = [];
		// The second route reuses the first's sweep; the third's banner differs, so it sweeps and learns its own rule.
		for ( const html of [ route( 0.1754, 'First' ), route( 0.1754, 'Second, longer article' ), route( 0.2, 'Third' ) ] ) {
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			await page.setContent( html );
			const result = await learnAndApplyFluidGeometry( page, { document: 'desktop', settleMs: 50, memo } );
			await page.setViewportSize( { width: 390, height: 900 } );
			learned.push( [ result.sampledWidths.length, await page.locator( '#banner' ).evaluate( element => `${ element.getAttribute( 'style' ) } ${ getComputedStyle( element ).height }` ) ] );
			await page.close();
		}
		expect( learned[ 0 ]![ 0 ] ).toBeGreaterThan( 3 );
		expect( learned[ 1 ] ).toEqual( [ 3, learned[ 0 ]![ 1 ] ] );
		expect( learned[ 0 ]![ 1 ] ).toBe( 'height: 17.54vw; 68.3906px' );
		expect( learned[ 2 ]![ 0 ] ).toBeGreaterThan( 3 );
		expect( learned[ 2 ]![ 1 ] ).toBe( 'height: 20vw; 78px' );
	}, 60_000 );

	// Two local browser routes (~8s): one full sweep, then only the memo probes, even with new constant content.
	it( 'reuses shared header series despite new constant content, duplicate ids, root state classes and identity-scale origins', async ({ newPage }) => {
		const memo: FluidSeriesMemo = new Map();
		const lookup = vi.spyOn( memo, 'get' );
		const learned = [];
		for ( const [ index, height ] of [ 200, 600 ].entries() ) {
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			try {
				await page.setContent( `
					<!doctype html><html class="runtime-${ index }"><body class="cookiebot-theme ${ index ? 'has-action-bar' : 'show-all-popups' }">
					<style>main { height: ${ height }px; }</style>
					<div class="frame" style="width:100%;transform:scale(1)"><header style="font-size:10px">Shared header</header><main>Route content</main></div>
					${ index ? '<aside style="min-height:42px">New constant content</aside>' : '' }
					<p><span id="card"><i style="display:block;min-height:10px"></i></span></p><p><span id="card"><i style="display:block;min-height:10px"></i></span></p>
					<script>
						const update = () => {
							const frame = document.querySelector('.frame');
							frame.style.transform = innerWidth < 768 ? 'matrix(0.8,0,0,0.8,0,0)' : 'matrix(1,0,0,1,0,0)';
							frame.style.transformOrigin = innerWidth < 768 ? '0 0' : '';
							document.querySelector('header').style.fontSize = innerWidth * 0.02 + 'px';
						};
						addEventListener('resize', update); update();
					</script></body></html>` );
				const origin = await page.locator( '.frame' ).evaluate( node => getComputedStyle( node ).transformOrigin );
				lookup.mockClear();
				const result = await learnAndApplyFluidGeometry( page, { document: 'desktop', settleMs: 10, memo } );
				if ( index === 1 ) {
					expect( lookup ).toHaveBeenCalled();
					expect( lookup.mock.results.some( call => call.value !== undefined ) ).toBe( true );
					expect( lookup.mock.results.some( call => call.value === undefined ) ).toBe( true );
					expect( await page.locator( 'aside' ).getAttribute( 'style' ) ).toBe( 'min-height:42px' );
				}
				learned.push( {
					origin, result,
					rules: await page.locator( 'style[data-blocks-engine-capture-fluid-rules]' ).allTextContents(),
					header: await page.locator( 'header' ).getAttribute( 'style' ),
				} );
			} finally { await page.close(); }
		}
		const [ first, second ] = learned;
		expect( second!.origin ).not.toBe( first!.origin );
		expect( first!.result.sampledWidths.length ).toBeGreaterThan( 3 );
		expect( second!.result.sampledWidths ).toEqual( [ 390, 768, 1920 ] );
		expect( second!.result.applied ).toBe( 3 );
		expect( second!.result.applied ).toBe( first!.result.applied );
		expect( second!.result.unmodelled ).toBe( 0 );
		expect( second!.result.byKind ).toEqual( first!.result.byKind );
		expect( second!.rules ).toEqual( first!.rules );
		expect( second!.header ).toEqual( first!.header );
	}, 60_000 );

	// Two local routes (~8s): a real-capture-shaped template whose collection item
	// id, title and body text differ per route still shares one sweep.
	it( 'shares a sweep across sibling template routes with route-specific ids and text', async ({ newPage }) => {
		const route = ( item: string, title: string, text: string ) => `
			<div id="SITE_CONTAINER"><header id="SITE_HEADER"><nav style="height:64px">Menu</nav></header>
			<main id="PAGES_CONTAINER">
				<div id="comp-lzgyw5od_r_comp-l55eyukw" class="AWXfZq comp-lzgyw5od_r_comp-l55eyukw wixui-rich-text"><h2 class="font_2 wixui-rich-text__text" style="font-size:24px">${ title }</h2></div>
				<div id="gallery-horizontal-scroll-comp-lzgyw5od_r_comp-lebal6le" class="gallery-column"><div class="gallery-horizontal-scroll-inner">
					<div id="pgi${ item }_0_0" class="gallery-item-container visible" style="height:10px"></div>
				</div></div>
				<div class="copy"><div class="rule" style="height:40px"></div><p>${ text }</p></div>
			</main></div>
			<script>
				const update = () => document.querySelector('.gallery-item-container').style.height = (innerWidth * 0.3) + 'px';
				addEventListener('resize', update); update();
			</script>`;
		const memo: FluidSeriesMemo = new Map();
		const learned = [];
		for ( const html of [
			route( '42c9b63de23047d8b796680df5fccf4c', 'Project Title 5', 'Short.' ),
			route( '84e257f9b6c24dd8a0b7b96cbf6f8f34', 'Project Title 4', 'A much longer description of this project. '.repeat( 40 ) ),
		] ) {
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			try {
				await page.setContent( html );
				let stats: FluidSweepStats | undefined;
				const result = await learnAndApplyFluidGeometry( page, { document: 'desktop', settleMs: 10, memo, onSweep: value => { stats = value; } } );
				learned.push( { result, stats: stats!, item: await page.locator( '.gallery-item-container' ).getAttribute( 'style' ) } );
			} finally { await page.close(); }
		}
		const [ first, second ] = learned;
		expect( first!.result.sampledWidths.length ).toBeGreaterThan( 3 );
		expect( first!.stats.reused ).toBe( 0 );
		// Every tagged element (nav, title, gallery item, rule) comes from the first sweep.
		expect( second!.stats ).toMatchObject( { sampled: 3, reused: 4 } );
		expect( second!.result.sampledWidths ).toEqual( [ 390, 768, 1920 ] );
		expect( second!.result.byKind ).toEqual( first!.result.byKind );
		expect( second!.item ).toBe( first!.item );
		expect( fluidSweepLogLine( 'https://example.com/a', 'desktop', second!.stats ) ).toMatch( /^\[fluid\] https:\/\/example\.com\/a sampled=3 reused=4 waited=\d+$/ );
	}, 60_000 );

	it( 'learns the ceiling when the widest sample is capped', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `
			<h1 id="portfolio" style="font-size: 10px">PORTFOLIO</h1>
			<script>
				const update = () => document.querySelector('#portfolio').style.fontSize = Math.min(innerWidth * 0.2, 300) + 'px';
				addEventListener('resize', update);
				update();
			</script>
		` );

		await learnAndApplyFluidGeometry( page, {
			widths: [ 768, 1024, 1280, 1440, 1920 ],
			settleMs: 50,
		} );

		expect( await page.locator( '#portfolio' ).getAttribute( 'style' ) ).toContain( 'font-size: min(300px, 20vw)' );
		// At an unsampled width past the switch the ceiling, not the slope, must win.
		await page.setViewportSize( { width: 1600, height: 900 } );
		expect(
			await page.locator( '#portfolio' ).evaluate( ( element ) => getComputedStyle( element ).fontSize )
		).toBe( '300px' );
		await page.close();
	}, 20_000 );

	it( 'ships one rule per regime when the container share changes at the mobile breakpoint', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `
			<style>
				#scaled-container { width: 88vw; }
				@media (min-width: 768px) { #scaled-container { width: 96vw; } }
			</style>
			<div id="scaled-container">
				<h1 id="portfolio" style="font-size: 10px">PORTFOLIO</h1>
			</div>
			<script>
				const update = () => {
					const container = document.getElementById('scaled-container');
					document.getElementById('portfolio').style.fontSize = (container.clientWidth * 0.2434) + 'px';
				};
				addEventListener('resize', update);
				update();
			</script>
		` );

		await learnAndApplyFluidGeometry( page, {
			widths: [ 390, 600, 768, 1024, 1280, 1440, 1920 ],
			settleMs: 50,
		} );

		// Above 768px the box spans 96% of the viewport but on a phone it
		// spans 88%, so no single vw expression reproduces both regimes. The
		// rules live in a stylesheet keyed by a persistent attribute, and the
		// runtime's inline pixels must not outrank them.
		const style = await page.locator( 'style[data-blocks-engine-capture-fluid-rules]' ).textContent();
		expect( style ).toContain( '@media (max-width:767px)' );
		expect( style ).toContain( '21.4192vw' );
		expect( style ).toContain( '@media (min-width:768px)' );
		expect( style ).toContain( '23.3639vw' );
		expect( await page.locator( '#portfolio' ).getAttribute( 'data-blocks-engine-capture-fluid-segment' ) ).toBeTruthy();
		expect( await page.locator( '#portfolio' ).getAttribute( 'style' ) ).not.toContain( 'font-size' );

		// A width the sweep sampled on the mobile regime: the source's own
		// runtime renders 83.5px here; a single desktop fit would render 91.2px.
		await page.setViewportSize( { width: 390, height: 900 } );
		await page.waitForTimeout( 80 );
		const mobileFontSize = await page
			.locator( '#portfolio' )
			.evaluate( ( element ) => parseFloat( getComputedStyle( element ).fontSize ) );
		expect( Math.abs( mobileFontSize - 83.5 ) ).toBeLessThanOrEqual( 2 );

		// The desktop regime must stay exact too.
		await page.setViewportSize( { width: 1440, height: 900 } );
		await page.waitForTimeout( 80 );
		const desktopFontSize = await page
			.locator( '#portfolio' )
			.evaluate( ( element ) => parseFloat( getComputedStyle( element ).fontSize ) );
		expect( Math.abs( desktopFontSize - 0.2434 * 1382 ) ).toBeLessThanOrEqual( 2 );
		await page.close();
	}, 20_000 );

	// #2210: two default sweeps of one fixture (~6s). A document served only at or
	// below 479px samples only those widths and fits them as the full ladder does.
	it( 'sweeps only the width band a document is served in, with the same in-band fit', async ({ newPage }) => {
		const fixture = `
			<style>
				#scaled-container { width: 88vw; }
				@media (min-width: 768px) { #scaled-container { width: 96vw; } }
			</style>
			<div id="scaled-container"><h1 id="portfolio" style="font-size: 10px">PORTFOLIO</h1></div>
			<script>
				const update = () => {
					document.getElementById('portfolio').style.fontSize = (document.getElementById('scaled-container').clientWidth * 0.2434) + 'px';
				};
				addEventListener('resize', update);
				update();
			</script>`;
		const band = { max: 479 };
		const inBand = [ 320, 390, 479 ];
		const learn = async ( widthRange?: { max: number } ) => {
			const page = await newPage( { viewport: { width: 390, height: 900 } } );
			try {
				await page.setContent( fixture );
				const result = await learnAndApplyFluidGeometry( page, { document: 'mobile', settleMs: 50, ...( widthRange ? { widthRange } : {} ) } );
				// The learned CSS, not the live runtime, must size the copy.
				await page.evaluate( () => { document.getElementById( 'portfolio' )!.style.removeProperty( 'font-size' ); } );
				const sizes: number[] = [];
				for ( const width of inBand ) {
					await page.setViewportSize( { width, height: 900 } );
					sizes.push( await page.locator( '#portfolio' ).evaluate( element => parseFloat( getComputedStyle( element ).fontSize ) ) );
				}
				return { sampled: result.sampledWidths, sizes };
			} finally { await page.close(); }
		};
		const full = await learn();
		const banded = await learn( band );
		expect( full.sampled.some( width => width > band.max ) ).toBe( true );
		expect( banded.sampled.length ).toBeGreaterThan( 0 );
		expect( banded.sampled.every( width => width <= band.max ) ).toBe( true );
		expect( banded.sampled ).toContain( band.max );
		inBand.forEach( ( width, index ) => {
			expect( Math.abs( banded.sizes[ index ]! - full.sizes[ index ]! ) ).toBeLessThanOrEqual( 1 );
			// The source's own phone rule: 24.34% of an 88vw container.
			expect( Math.abs( banded.sizes[ index ]! - width * 0.88 * 0.2434 ) ).toBeLessThanOrEqual( 2 );
		} );
	}, 30_000 );

	it( 'keeps segmented rules authoritative when the source runtime writes pixels after learning', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `
			<style>
				#scaled-container { width: 88vw; }
				@media (min-width: 768px) { #scaled-container { width: 96vw; } }
			</style>
			<div id="scaled-container">
				<h1 id="portfolio" style="font-size: 10px">PORTFOLIO</h1>
			</div>
			<script>
				const update = () => {
					const container = document.getElementById('scaled-container');
					document.getElementById('portfolio').style.fontSize = (container.clientWidth * 0.2434) + 'px';
				};
				addEventListener('resize', update);
				update();
			</script>
		` );

		await learnAndApplyFluidGeometry( page, {
			widths: [ 390, 600, 768, 1024, 1280, 1440, 1920 ],
			settleMs: 50,
		} );

		expect( await page.locator( 'style[data-blocks-engine-capture-fluid-rules]' ).textContent() ).toContain( '21.4192vw' );
		// A late runtime write (viewport resize, re-layout) would put back
		// inline pixels, which outrank the stylesheet at every width. The
		// capture must strip them until serialization.
		await page.setViewportSize( { width: 1024, height: 900 } );
		await page.waitForTimeout( 120 );
		expect( await page.locator( '#portfolio' ).getAttribute( 'style' ) ).not.toContain( 'font-size' );
		const fontSize = await page
			.locator( '#portfolio' )
			.evaluate( ( element ) => parseFloat( getComputedStyle( element ).fontSize ) );
		expect( Math.abs( fontSize - 0.2434 * 983 ) ).toBeLessThanOrEqual( 2 );
		await page.close();
	}, 20_000 );

	it( 'keeps mixed-unit image height responsive and intrinsic width aligned after serialization', async ({ newPage }) => {
		const source = await newPage( { viewport: { width: 1440, height: 900 } } );
		await source.setContent( `
			<style>
				#frame { position: relative; width: 420px; height: 228px; left: 84px }
				@media (max-width: 500px) { #frame { --image-height: 208px } }
				@media (min-width: 501px) and (max-width: 767px) { #frame { --image-height: 100% } }
				#image { position: absolute; width: var(--image-width); height: var(--image-height) }
			</style>
			<div id="frame" style="--image-height: 369.333px; --image-width: 231px"><div id="image"></div></div>
			<script>
				const update = () => {
					const frame = document.querySelector( '#frame' );
					const height =
						innerWidth < 768
							? innerWidth === 390
								? '208px'
								: '100%'
							: ( innerWidth * 0.23 ) + 'px';
					frame.style.setProperty( '--image-height', height );
				};
				addEventListener( 'resize', update );
				update();
			</script>` );
		const heights: Record< number, number > = {};
		for ( const width of [ 390, 600, 768, 1024, 1280, 1440, 1536, 1680, 1792, 1920 ] ) {
			await source.setViewportSize( { width, height: 900 } );
			await source.waitForFunction( () => {
				const expected = innerWidth < 768 ? innerWidth === 390 ? '208px' : '100%' : `${ innerWidth * 0.23 }px`;
				return document.querySelector< HTMLElement >( '#frame' )!.style.getPropertyValue( '--image-height' ) === expected;
			} );
			heights[ width ] = ( await source.locator( '#image' ).boundingBox() )!.height;
		}
		await learnAndApplyFluidGeometry( source, { settleMs: 30 } );
		const html = await source.evaluate( () => {
			document.querySelectorAll( 'script' ).forEach( ( script ) => script.remove() );
			return document.documentElement.outerHTML;
		} );
		const copy = await newPage( { viewport: { width: 1440, height: 900 } } );
		await copy.setContent( html );
		for ( const width of [ 390, 600, 1600, 1728 ] ) {
			await copy.setViewportSize( { width, height: 900 } );
			const box = ( await copy.locator( '#image' ).boundingBox() )!;
			expect(
				Math.abs( box.height - ( heights[ width ] ?? width * 0.23 ) ),
				`height at ${ width }`
			).toBeLessThanOrEqual( 2 );
			expect( box.width, `intrinsic width at ${ width }` ).toBe( 231 );
			expect( box.x, `alignment at ${ width }` ).toBe( 92 );
		}
		await copy.close();
		await source.close();
	}, 30_000 );

	// #1414: px, `100%` and px regimes each stay bounded to the widths they were observed at.
	it( 'bounds runtime custom-property regimes that switch between px and 100%', async ({ newPage }) => {
		const source = await newPage( { viewport: { width: 1440, height: 900 } } );
		const copy = await newPage();
		const expected = ( width: number ) => width < 700 ? `${ width * 0.3256 }px` : width < 768 ? '100%' : `${ width * 0.3 + 30 }px`;
		try {
			await source.setContent( `<style>body{margin:0}#frame{height:400px}#box{height:var(--h)}</style>
				<div id="frame" style="--h:462px"><div id="box"></div></div>
				<script>const expected=${ expected.toString() };
				const update=()=>document.querySelector('#frame').style.setProperty('--h',expected(innerWidth));
				addEventListener('resize',update);update();</script>` );
			await learnAndApplyFluidGeometry( source, { widths: [ 390, 600, 700, 740, 767, 768, 1024, 1440 ], settleMs: 10 } );
			await source.locator( 'script' ).evaluateAll( nodes => nodes.forEach( node => node.remove() ) );
			await copy.setContent( await source.content() );
			for ( const width of [ 390, 740, 1440 ] ) {
				await copy.setViewportSize( { width, height: 900 } );
				const [ declared, height ] = await copy.locator( '#frame' ).evaluate( node => [
					getComputedStyle( node ).getPropertyValue( '--h' ).trim(),
					node.querySelector( '#box' )!.getBoundingClientRect().height,
				] as const );
				if ( width === 740 ) expect( declared, 'declared at 740' ).toBe( '100%' );
				else expect( Math.abs( height - parseFloat( expected( width ) ) ), `height at ${ width }` ).toBeLessThanOrEqual( 2 );
			}
		} finally { await source.close(); await copy.close(); }
	}, 30_000 );

	// One sweep (~3s): all siblings retain both coordinates across a row wrap.
	it( 'carries every translated grid item through shared wrap bands', async ({ newPage }) => {
		const source = await newPage( { viewport: { width: 1440, height: 900 } } );
		const copy = await newPage();
		try {
			await source.setContent( `<style>body{margin:0}.grid{position:relative}.item{position:absolute;left:0;top:0;width:25vw;height:100px}@media(max-width:767px){.item{width:50vw}}</style>
				<div class="grid"><div class="item"></div><div class="item"></div><div class="item"></div><div class="item"></div></div>
				<script>const place=()=>{const columns=innerWidth>=768?4:2;document.querySelectorAll('.item').forEach((item,i)=>{
				item.style.transform='translate3d('+i%columns*innerWidth/columns+'px,'+Math.floor(i/columns)*100+'px,0)';
				})};addEventListener('resize',place);place();</script>` );
			await learnAndApplyFluidGeometry( source, { widths: [ 390, 600, 767, 768, 1024, 1440 ], settleMs: 10 } );
			await source.locator( 'script' ).evaluateAll( nodes => nodes.forEach( node => node.remove() ) );
			await copy.setContent( await source.content() );
			for ( const width of [ 390, 600, 767, 768, 1440 ] ) {
				await copy.setViewportSize( { width, height: 900 } );
				const positions = await copy.locator( '.item' ).evaluateAll( nodes => nodes.map( node => {
					const { x, y } = node.getBoundingClientRect(); return { x, y };
				} ) );
				const columns = width >= 768 ? 4 : 2;
				positions.forEach( ( position, index ) => {
					expect( position.x, `item ${ index + 1 } x at ${ width }` ).toBeCloseTo( index % columns * width / columns, 0 );
					expect( position.y, `item ${ index + 1 } y at ${ width }` ).toBe( Math.floor( index / columns ) * 100 );
				} );
			}
		} finally {
			await copy.close();
			await source.close();
		}
	}, 20_000 );

	// One sweep (~4s): a debounced resize handler first leaves the previous
	// width's matrix() in place, then writes this width's layout once. That
	// single relayout is layout, not script motion.
	it( 'carries debounced script-positioned items through stacked phone bands', async ({ newPage }) => {
		const source = await newPage( { viewport: { width: 1440, height: 900 } } );
		const copy = await newPage();
		try {
			await source.setContent( `<style>body{margin:0}.gallery{position:relative}.item{position:absolute;left:0;top:0;height:200px}</style>
				<div class="gallery"><div class="item"></div><div class="item"></div><div class="item"></div></div>
				<script>const place=()=>document.querySelectorAll('.item').forEach((item,i)=>{const row=innerWidth>=768;
				item.style.transform='matrix(1, 0, 0, 1, '+(row?i*innerWidth/3:0)+', '+(row?0:i*220)+')';item.style.width=(row?innerWidth/3-10:innerWidth-20)+'px';
				});let timer;addEventListener('resize',()=>{clearTimeout(timer);timer=setTimeout(place,120)});place();</script>` );
			await learnAndApplyFluidGeometry( source, { widths: [ 390, 600, 767, 768, 1024, 1440 ], settleMs: 10 } );
			await source.locator( 'script' ).evaluateAll( nodes => nodes.forEach( node => node.remove() ) );
			await copy.setContent( await source.content() );
			for ( const width of [ 390, 768, 1440 ] ) {
				await copy.setViewportSize( { width, height: 900 } );
				const positions = await copy.locator( '.item' ).evaluateAll( nodes => nodes.map( node => {
					const { x, y } = node.getBoundingClientRect(); return { x, y };
				} ) );
				positions.forEach( ( position, index ) => {
					expect( position.x, `item ${ index + 1 } x at ${ width }` ).toBeCloseTo( width >= 768 ? index * width / 3 : 0, 0 );
					expect( position.y, `item ${ index + 1 } y at ${ width }` ).toBe( width >= 768 ? 0 : index * 220 );
				} );
			}
		} finally {
			await copy.close();
			await source.close();
		}
	}, 20_000 );

	it( 'learns a translated positioned image owner across independent widths', async ({ newPage }) => {
		const source = await newPage( { viewport: { width: 1440, height: 900 } } );
		await source.setContent( `
			<style>body { margin: 0 }</style>
			<div id="frame" style="position: relative; width: 100vw; height: 300px">
				<div id="owner" style="position: absolute; width: 231px; height: 228px; transform: matrix(1, 0, 0, 1, 754.776, 0)">
					<img id="image" width="231" height="228" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='231' height='228'/%3E">
				</div>
			</div>
			<script>
				const update = () => {
					const x = innerWidth * 0.52415;
					document.querySelector( '#owner' ).style.transform = 'matrix(1, 0, 0, 1, ' + x + ', 0)';
				};
				addEventListener( 'resize', update );
				update();
			</script>` );
		for ( const width of [ 390, 600, 768, 1024, 1280, 1440, 1536, 1840, 1920 ] ) {
			await source.setViewportSize( { width, height: 900 } );
			await source.waitForTimeout( 10 );
		}
		await learnAndApplyFluidGeometry( source, { settleMs: 30 } );
		const html = await source.evaluate( () => {
			document.querySelectorAll( 'script' ).forEach( ( script ) => script.remove() );
			return document.documentElement.outerHTML;
		} );
		const copy = await newPage( { viewport: { width: 1440, height: 900 } } );
		await copy.setContent( html );
		for ( const width of [ 1600, 1728 ] ) {
			await copy.setViewportSize( { width, height: 900 } );
			const box = await copy.locator( '#image' ).boundingBox();
			expect( Math.abs( box!.x - width * 0.52415 ), `image x at ${ width }` ).toBeLessThanOrEqual( 2 );
			expect( box!.width ).toBe( 231 );
		}
		await copy.close();
		await source.close();
	}, 30_000 );

	it( 'keeps an inactive responsive slide offstage through the tablet range', async ({ newPage }) => {
		const source = await newPage( { viewport: { width: 1440, height: 900 } } );
		await source.setContent( `
			<style>body{margin:0}#track{position:relative;width:100vw;height:180px;overflow:hidden}#slide{position:absolute;width:320px;height:160px}</style>
			<div id="track"><div id="slide" style="transform:matrix(1,0,0,1,1402,0)">Inactive testimonial</div></div>
			<script>
				const update=()=>{const x=innerWidth<800?innerWidth-4:innerWidth-38;document.querySelector('#slide').style.transform='matrix(1,0,0,1,'+x+',0)};
				addEventListener('resize',update);update();
			</script>` );
		const widths = [ 390, 600, 767, 768, 799, 800, 1024, 1440 ];
		const sourcePhase = new Map<number, number>();
		for ( const width of widths ) {
			await source.setViewportSize( { width, height: 900 } );
			await source.waitForTimeout( 5 );
			sourcePhase.set( width, ( await source.locator( '#slide' ).boundingBox() )!.x );
		}
		await learnAndApplyFluidGeometry( source, { widths, settleMs: 20 } );
		const html = await source.evaluate( () => {
			document.querySelectorAll( 'script' ).forEach( script => script.remove() );
			return document.documentElement.outerHTML;
		} );
		const copy = await newPage( { viewport: { width: 1440, height: 900 } } );
		await copy.setContent( html );
		for ( const width of [ 390, 768, 1440 ] ) {
			await copy.setViewportSize( { width, height: 900 } );
			const slide = ( await copy.locator( '#slide' ).boundingBox() )!;
			const track = ( await copy.locator( '#track' ).boundingBox() )!;
			expect( Math.abs( slide.x - sourcePhase.get( width )! ), `source/copy phase at ${ width }` ).toBeLessThanOrEqual( 2 );
			if ( width === 768 ) expect( slide.x ).toBeGreaterThanOrEqual( track.x + track.width );
		}
		await copy.close();
		await source.close();
	}, 30_000 );

	it( 'handles measured wrappers removed at the last sweep and restored capture width without waiting', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		// Missing nodes must be read immediately, not through locator auto-wait.
		page.setDefaultTimeout( 500 );
		try {
			await page.setContent( `
				<p><span id="wrapper-last" style="transform: matrix(1, 0, 0, 1, 39, 0)">Last-width text</span></p>
				<p><span id="wrapper-restore" style="transform: matrix(1, 0, 0, 1, 39, 0)">Restored-width text</span></p>
				<div id="survivor" style="transform: matrix(1, 0, 0, 1, 78, 0)">Surviving translation</div>
				<script>
					let swept = false;
					addEventListener( 'resize', () => {
						const last = document.querySelector( '#wrapper-last' );
						const restored = document.querySelector( '#wrapper-restore' );
						if ( last && innerWidth === 1920 ) last.replaceWith( ...last.childNodes );
						else if ( last ) last.style.transform = 'matrix(1, 0, 0, 1, ' + innerWidth * 0.1 + ', 0)';
						if ( restored && innerWidth === 390 && swept ) restored.replaceWith( ...restored.childNodes );
						else if ( restored ) restored.style.transform = 'matrix(1, 0, 0, 1, ' + innerWidth * 0.1 + ', 0)';
						document.querySelector( '#survivor' ).style.transform = 'matrix(1, 0, 0, 1, ' + innerWidth * 0.2 + ', 0)';
						if ( innerWidth !== 390 ) swept = true;
					} );
				</script>
			` );
			const result = await learnAndApplyFluidGeometry( page, {
				widths: [ 600, 1024, 1440, 1920 ], settleMs: 20, document: 'mobile',
			} );
			expect( result.applied ).toBe( 1 );
			expect( result.unmodelled ).toBe( 2 );
			expect( page.viewportSize()?.width ).toBe( 390 );
			expect( await page.locator( '#wrapper-last, #wrapper-restore' ).count() ).toBe( 0 );
			expect( await page.locator( 'p' ).allTextContents() ).toEqual( [ 'Last-width text', 'Restored-width text' ] );
			expect( await page.locator( '[data-blocks-engine-capture-fluid-id]' ).count() ).toBe( 0 );
			expect( await page.locator( '#survivor' ).getAttribute( 'data-blocks-engine-capture-fluid-segment' ) ).toBeTruthy();
			expect( await page.locator( '#survivor' ).evaluate( element => getComputedStyle( element ).transform ) )
				.toBe( 'matrix(1, 0, 0, 1, 78, 0)' );
		} finally {
			await page.close();
		}
	}, 15_000 );

	it( 'preserves authored non-translation matrices and rejects scale or rotation introduced at sweep or viewport restore', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( `
				<div id="authored-scale" style="transform: matrix(2, 0, 0, 2, 40, 0)"></div>
				<div id="authored-rotation" style="transform: matrix(0, 1, -1, 0, 40, 0)"></div>
				<div id="authored-y" style="transform: matrix(1, 0, 0, 1, 40, 24)"></div>
				<div id="sweep-rotation" style="transform: matrix(1, 0, 0, 1, 39, 0)"></div>
				<div id="sweep-scale" style="transform: matrix(1, 0, 0, 1, 39, 0)"></div>
				<div id="restore-rotation" style="transform: matrix(1, 0, 0, 1, 754.776, 0)"></div>
				<div id="restore-scale" style="transform: matrix(1, 0, 0, 1, 754.776, 0)"></div>
				<script>
					let visitedCaptureWidth = false;
					addEventListener( 'resize', () => {
						for ( const id of [ 'sweep-rotation', 'sweep-scale' ] ) {
							const terminal = innerWidth === 1920 || ( innerWidth === 1440 && visitedCaptureWidth );
						document.getElementById( id ).style.transform = terminal
								? id === 'sweep-rotation' ? 'matrix(0, 1, -1, 0, 192, 0)' : 'matrix(2, 0, 0, 2, 192, 0)'
								: 'matrix(1, 0, 0, 1, ' + innerWidth * 0.1 + ', 0)';
						}
						for ( const id of [ 'restore-rotation', 'restore-scale' ] ) {
							const restored = innerWidth === 1440 && visitedCaptureWidth;
						document.getElementById( id ).style.transform = restored
								? id === 'restore-rotation' ? 'matrix(0, 1, -1, 0, 754.776, 24)' : 'matrix(2, 0, 0, 2, 754.776, 0)'
								: 'matrix(1, 0, 0, 1, ' + ( innerWidth * 0.52415 ) + ', 0)';
						}
						if ( innerWidth === 1440 ) visitedCaptureWidth = true;
					} );
				</script>
			` );
			await learnAndApplyFluidGeometry( page, { widths: [ 600, 1024, 1440, 1920 ], settleMs: 20 } );

			for ( const [ id, matrix ] of [
				[ 'authored-scale', 'matrix(2, 0, 0, 2, 40, 0)' ],
				[ 'authored-rotation', 'matrix(0, 1, -1, 0, 40, 0)' ],
				[ 'authored-y', 'matrix(1, 0, 0, 1, 40, 24)' ],
				[ 'sweep-rotation', 'matrix(0, 1, -1, 0, 192, 0)' ],
				[ 'sweep-scale', 'matrix(2, 0, 0, 2, 192, 0)' ],
				[ 'restore-rotation', 'matrix(0, 1, -1, 0, 754.776, 24)' ],
				[ 'restore-scale', 'matrix(2, 0, 0, 2, 754.776, 0)' ],
			] ) {
				expect( await page.locator( `#${ id }` ).evaluate( element => getComputedStyle( element ).transform ), `${ id } computed transform` ).toBe( matrix );
				expect( await page.locator( `#${ id }` ).getAttribute( 'data-blocks-engine-capture-fluid-segment' ), `${ id } must not get a learned segment` ).toBeNull();
			}
		} finally {
			await page.close();
		}
	}, 20_000 );

	it( 'learns a runtime-written header offset as media-scoped padding rules', async ({ newPage }) => {
		// A fixed header's clearance is written onto the first section as
		// inline pixels: mobile padding is 12vw of chrome plus 37.5px of
		// header content; desktop is chrome content the sweep cannot formula
		// (given here exactly as the live site reported it at the sampled
		// widths). The learned rules must reproduce both regimes and leave
		// the unfittable desktop tail at the value it observed.
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		// The site also offsets the section from a more specific author rule
		// reading a runtime variable that is only measured at load, as real
		// platforms do. The runtime's inline pixels outranked that rule; the
		// learned rules replace them, so they must outrank it too — or the
		// copy silently ships the variable's frozen capture-width value.
		await page.setContent( `
			<style>:root { --header-height: 79.0469px; }
			main .sections .page-section:first-child { padding-top: var(--header-height, 100px); }</style>
			<main><div class="sections"><section id="first-section" class="page-section" data-test="page-section" style="min-height: 1vh; padding-top: 79.0469px"></section></div></main>
			<script>
				const desktop = { 1024: 61.8438, 1280: 72.375, 1440: 79.0469, 1920: 88.8281 };
				const update = () => {
					const width = innerWidth;
					const pad = width < 800
						? width * 0.12 + 37.5
						: width <= 1024 ? desktop[1024]
						: width <= 1280 ? desktop[1024] + (width - 1024) / 256 * (desktop[1280] - desktop[1024])
						: width <= 1440 ? desktop[1280] + (width - 1280) / 160 * (desktop[1440] - desktop[1280])
						: desktop[1440] + (width - 1440) / 480 * (desktop[1920] - desktop[1440]);
					document.getElementById('first-section').style.paddingTop = pad + 'px';
				};
				addEventListener('resize', update);
				update();
			</script>
		` );

		await learnAndApplyFluidGeometry( page, {
			widths: [ 390, 600, 768, 1024, 1280, 1440, 1920 ],
			settleMs: 50,
		} );

		const style = await page.locator( 'style[data-blocks-engine-capture-fluid-rules]' ).textContent();
		expect( style ).toContain( '@media (max-width:1023px)' );
		expect( style ).toContain( 'calc(12vw + 37.5px)' );
		expect( style ).toContain( '@media (min-width:1024px) and (max-width:1919px)' );
		expect( style ).toContain( '@media (min-width:1920px)' );
		expect( await page.locator( '#first-section' ).getAttribute( 'data-blocks-engine-capture-fluid-segment' ) ).toBeTruthy();
		expect( await page.locator( '#first-section' ).getAttribute( 'style' ) ).not.toContain( 'padding-top' );

		// A late runtime write must not put inline pixels back above the rules.
		await page.setViewportSize( { width: 1000, height: 900 } );
		await page.waitForTimeout( 120 );
		expect( await page.locator( '#first-section' ).getAttribute( 'style' ) ).not.toContain( 'padding-top' );

		// The mobile regime reproduces the source's clearance at 390.
		await page.setViewportSize( { width: 390, height: 900 } );
		await page.waitForTimeout( 80 );
		const mobilePadding = await page
			.locator( '#first-section' )
			.evaluate( ( element ) => parseFloat( getComputedStyle( element ).paddingTop ) );
		expect( Math.abs( mobilePadding - 84.3 ) ).toBeLessThanOrEqual( 1 );

		// The sampled desktop answer stays exact at the capture width.
		await page.setViewportSize( { width: 1440, height: 900 } );
		await page.waitForTimeout( 80 );
		const desktopPadding = await page
			.locator( '#first-section' )
			.evaluate( ( element ) => parseFloat( getComputedStyle( element ).paddingTop ) );
		expect( Math.abs( desktopPadding - 79.0469 ) ).toBeLessThanOrEqual( 1 );
		await page.close();
	}, 20_000 );

	it( 'learns runtime padding on ordinary rendered geometry without platform markers', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `
			<style>html { scroll-behavior:smooth } body { min-height:2400px }.hero { height: 180px; }</style>
			<main><div id="hero" class="hero" style="padding-top:178.781px"></div><div id="closed-menu" style="display:none;padding-top:240px"></div></main>
			<script>
				function updateHeaderClearance() {
					const width = innerWidth;
					const padding = width < 768 ? width * 0.12 + 36.97
						: width < 800 ? 242.156
						: 150.02 + width * 0.02;
					document.querySelector('#hero').style.paddingTop = padding + 'px';
				}
				addEventListener('resize', updateHeaderClearance);
				addEventListener('scroll', () => {
					if ( scrollY > 0 ) {
						document.querySelector('#hero').style.paddingTop = (parseFloat(document.querySelector('#hero').style.paddingTop) + 36) + 'px';
					} else updateHeaderClearance();
				});
				updateHeaderClearance();
			</script>
		` );
		await learnAndApplyFluidGeometry( page, {
			widths: [ 390, 600, 767, 768, 769, 799, 800, 801, 1024, 1280, 1440 ],
			settleMs: 40,
		} );

		const rules = await page.locator( 'style[data-blocks-engine-capture-fluid-rules]' ).textContent();
		expect( rules ).toContain( 'padding-top' );
		expect( rules ).toContain( '@media' );
		expect( await page.locator( '#hero' ).getAttribute( 'style' ) ).not.toContain( 'padding-top' );
		expect( await page.locator( '#closed-menu' ).getAttribute( 'style' ) ).toContain( 'padding-top:240px' );
		expect( await page.locator( '#closed-menu' ).getAttribute( 'data-blocks-engine-capture-fluid-segment' ) ).toBeNull();
		await page.setViewportSize( { width: 768, height: 900 } );
		await page.waitForTimeout( 60 );
		expect( Number.parseFloat( await page.locator( '#hero' ).evaluate( element => getComputedStyle( element ).paddingTop ) ) ).toBeCloseTo( 242.156, 0 );
		await page.close();
	}, 40_000 );

	// Prototype.js (still served by many 2006–2012 sites) mixes its own methods
	// into Array.prototype: 1.6 turns `entries()` into a plain copy of the array,
	// 1.7 deletes it. Learning runs in the page's main world, so its in-page code
	// must not depend on the page keeping the native Array methods.
	it.for( [
		[ 'returns a copy of the array (Prototype 1.6)', 'Array.prototype.entries = function () { return this.slice(); };' ],
		[ 'is deleted (Prototype 1.7)', 'delete Array.prototype.entries;' ],
	] )( 'learns on a page whose library replaced Array.prototype.entries: %s', async ( [ _case, patch ], { newPage } ) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( `<script>${ patch }</script>
				<p id="text" style="font-size:18px">Text<br></p>
				<p id="spacer" style="width:720px"><br></p>
				<script>function update(){
					document.getElementById('text').style.fontSize = innerWidth / 80 + 'px';
					document.getElementById('spacer').style.width = innerWidth / 2 + 'px';
				} addEventListener('resize',update);update();</script>` );
			const result = await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 50 } );
			expect( result.applied ).toBeGreaterThanOrEqual( 2 );
			expect( await page.locator( '#text' ).getAttribute( 'style' ) ).toContain( 'vw' );
			expect( await page.locator( '#spacer' ).getAttribute( 'style' ) ).toMatch( /(?:50vw|100%)/ );
		} finally {
			await page.close();
		}
	} );
	describe( 'width band', () => {
		it( 'clamps the ladder to a band that holds the capture width, adding its edges', () => {
			expect( bandedWidths( DEFAULT_SWEEP_WIDTHS, sweepBand( { max: 479 }, 390 ) ) ).toEqual( [ 320, 360, 390, 414, 479 ] );
			expect( bandedWidths( DEFAULT_SWEEP_WIDTHS, sweepBand( { min: 480, max: 529 }, 504 ) ) ).toEqual( [ 480, 500, 529 ] );
			expect( bandedWidths( DEFAULT_SWEEP_WIDTHS, sweepBand( { min: 1280 }, 1440 ) ) ).toEqual( [ 1280, 1366, 1440, 1536, 1840, 1920 ] );
		} );
		it( 'keeps the full ladder without a usable band', () => {
			expect( sweepBand( undefined, 390 ) ).toBeUndefined();
			expect( sweepBand( {}, 390 ) ).toBeUndefined();
			expect( sweepBand( { min: 600, max: 500 }, 550 ) ).toBeUndefined();
			// Learned rules must reproduce the capture width.
			expect( sweepBand( { max: 360 }, 390 ) ).toBeUndefined();
			expect( bandedWidths( DEFAULT_SWEEP_WIDTHS, undefined ) ).toEqual( DEFAULT_SWEEP_WIDTHS );
		} );
	} );

	describe( 'adaptive refinement', () => {
		const series = ( values: Record< number, number > ) => Object.entries( values ).map( ( [ viewport, value ] ) => ( { viewport: Number( viewport ), value } ) );
		const coarse = [ 390, 600, 768, 1024, 1440, 1920 ];
		const sampled = ( rule: ( width: number ) => number, widths = coarse ) => series( Object.fromEntries( widths.map( width => [ width, rule( width ) ] ) ) );
		it( 'refines nothing when every series is one line with a neighbour across each interval', () => {
			expect( refinementWidths( [
				sampled( () => 10 ),
				sampled( width => width / 2 ),
				sampled( width => width * 0.12 + 37.5 ),
				// A straight side explains an interval: this clamp's knee sits on a sample.
				sampled( width => Math.min( 512, width / 2 ) ),
			], coarse ) ).toEqual( [] );
		} );
		it( 'does not let closely spaced samples explain a neighbouring step', () => {
			const widths = [ 320, 360, 390, 414, 600, 767, 768, 900, 1024, 1200, 1280, 1366, 1440, 1536, 1840, 1920 ];
			const values = [ 75.375, 80.1875, 83.7812, 86.6562, 109, 129.031, 129.156, 90.375, 95.3125, 102.375, 105.562, 109, 111.969, 115.812, 127.969, 131.156 ];
			const inGap = ( width: number ) => width > 768 && width < 900;
			expect( refinementWidths( [ widths.map( ( viewport, index ) => ( { viewport, value: values[ index ]! } ) ) ], widths ).some( inGap ) ).toBe( true );
			expect( refinementWidths( [ sampled( width => width * 0.12 + 37.5, widths ) ], widths ).filter( inGap ) ).toEqual( [] );
		} );
		it( 'bisects an unexplained interval with the ladder width nearest its midpoint', () => {
			// 768–1024 (midpoint 896) refines at 900; 1024–1440 (1232) at 1200; 1440–1920 (1680) at 1536.
			expect( refinementWidths( [ sampled( width => width >= 900 ? 600 : 300 ) ], coarse ) ).toEqual( [ 900 ] );
			expect( refinementWidths( [ sampled( width => Math.min( 1000, width * 0.85 ) ) ], coarse ) ).toEqual( [ 1200 ] );
			expect( refinementWidths( [ sampled( width => Math.min( 1000, width * 0.6 ) ) ], coarse ) ).toEqual( [ 1536 ] );
			// Separate changes refine in the same round; an interval beside one being
			// refined waits, since that sample may give it a straight window.
			expect( refinementWidths( [ sampled( width => width < 768 ? width : width >= 1440 ? 500 : 400 ) ], coarse ) ).toEqual( [ 500, 900, 1536 ] );
			expect( refinementWidths( [ sampled( width => width < 768 ? width : width >= 1440 ? 500 : 400 ), sampled( width => width >= 900 ? 600 : 300 ) ], coarse ) ).toEqual( [ 500, 900, 1536 ] );
		} );
		it( 'samples between large phones and 600 only when a series changes course there', () => {
			const widths = [ 320, 360, 390, 414, 600, 768, 1024, 1440, 1920 ];
			expect( refinementWidths( [ sampled( width => width / 2, widths ) ], widths ) ).toEqual( [] );
			expect( refinementWidths( [ sampled( width => width < 600 ? width * 2 : width / 2, widths ) ], widths ) ).toContain( 500 );
		} );
		it( 'refines a series that appears, vanishes or stops being pixels inside an interval', () => {
			expect( refinementWidths( [ series( { 390: 1, 600: 1, 768: 1, 1024: 1, 1440: 1 } ) ], coarse ) ).toEqual( [ 1536 ] );
			expect( refinementWidths( [ series( { 390: Number.NaN, 600: Number.NaN, 768: Number.NaN, 1024: 4, 1440: 4, 1920: 4 } ) ], coarse ) ).toEqual( [ 900 ] );
			// Absent at both ends of an interval: nothing there to learn.
			expect( refinementWidths( [ series( { 1024: 4, 1440: 4, 1920: 4 } ) ], coarse ) ).toEqual( [ 900 ] );
			expect( refinementWidths( [ series( { 1440: 4, 1920: 4 } ) ], coarse ) ).toEqual( [ 1200 ] );
		} );
		it( 'samples each common rule shape with a handful of widths', () => {
			// The whole sweep: coarse widths, then rounds until nothing is unexplained.
			const sweep = ( rule: ( width: number ) => number ) => {
				const widths = [ ...coarse ];
				for ( let next = refinementWidths( [ sampled( rule, widths ) ], widths ); next.length; next = refinementWidths( [ sampled( rule, widths ) ], widths ) ) widths.push( ...next );
				return widths.length;
			};
			expect( {
				proportional: sweep( width => width / 2 ),
				affine: sweep( width => width * 0.12 + 37.5 ),
				'mobile switch': sweep( width => width < 768 ? width - 20 : width / 2 ),
				'tablet-only regime': sweep( width => width >= 768 && width <= 800 ? 500 : width / 2 ),
				'desktop switch': sweep( width => width < 992 ? width * 0.9 : width * 0.5 + 40 ),
				'capped in the tablet gap': sweep( width => Math.min( 600, width * 0.6 ) ),
				'capped on the desktop': sweep( width => Math.min( 900, width * 0.75 ) ),
				'floored and capped': sweep( width => Math.max( 200, Math.min( 600, width * 0.5 ) ) ),
				'switch inside the tablet band': sweep( width => width >= 783 ? 600 : 300 ),
				'no relationship': sweep( width => Math.round( 400000 / width ) ),
			} ).toEqual( {
				proportional: 6, affine: 6, 'mobile switch': 8, 'tablet-only regime': 15, 'desktop switch': 7,
				'capped in the tablet gap': 7, 'capped on the desktop': 7, 'floored and capped': 9,
				'switch inside the tablet band': 10, 'no relationship': 17,
			} );
		} );
		it( 'explains a varying value\'s container too, never a perpetual mover', () => {
			const tracked = [ 390, 768, 1024 ].map( viewport => ( { viewport, value: viewport / 2, container: viewport } ) );
			const fixed = [ 390, 768 ].map( viewport => ( { viewport, value: 40, container: viewport } ) );
			const observations = new Map( [ [ 'desktop-0:width', tracked ], [ 'desktop-1:height', fixed ], [ 'desktop-2:width', tracked ] ] );
			expect( refinementSeries( observations, new Set( [ 'desktop-2' ] ) ) ).toEqual( [
				tracked, tracked.map( ( { viewport, container } ) => ( { viewport, value: container } ) ), fixed,
			] );
			// A parent that bends where its child is straight is refined (1024–1440
			// waits beside 768–1024, whose sample may explain it).
			const bending = [ 390, 600, 768, 1024, 1440, 1920 ].map( viewport => ( { viewport, value: viewport / 2, container: viewport === 1024 ? 900 : viewport } ) );
			expect( refinementWidths( refinementSeries( new Map( [ [ 'desktop-0:width', bending ] ] ), new Set() ), coarse ) ).toEqual( [ 900, 1536 ] );
		} );
		it( 'stops once a change sits between adjacent ladder widths', () => {
			const rule = ( width: number ) => width >= 783 ? 600 : 300;
			expect( refinementWidths( [ sampled( rule, [ ...coarse, 775, 783, 801 ] ) ], [ ...coarse, 775, 783, 801 ] ) ).toEqual( [] );
			// An explicit ladder bounds refinement the same way.
			expect( refinementWidths( [ sampled( rule, [ 390, 1920 ] ) ], [ 390, 1920 ], [ 390, 1920 ] ) ).toEqual( [] );
		} );
	} );
} );
