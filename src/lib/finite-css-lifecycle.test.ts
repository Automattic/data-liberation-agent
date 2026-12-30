import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { devices, type Page } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import * as cheerio from 'cheerio';
import { observeViewportEntrances, stampViewportEntrances, collectViewportEntranceStartup, visitPendingCssEntrances, withViewportEntrances } from './viewport-entrances.js';
import { capturePageHtml } from './screenshot/page-serialization.js';
import { exportWebsiteCapture } from './capture-export.js';
import { observePage } from './fidelity/check.js';
import { checkMotion } from './fidelity/rendered-contract-checks.js';
import { createReferenceCollector } from './fidelity/reference.js';
import type { DeviceDocumentSelection } from './document-selection.js';

const fixture = ( repeat: boolean, startup = false ) => `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
body{margin:0;width:980px}.spacer{height:${ startup ? 350 : 1100 }px}.entrance{position:relative;left:${ startup ? 10 : 740 }px;width:200px;height:150px;background:red}
.entrance:not([data-state="complete"]){animation:neutralFade 450ms linear backwards paused,neutralClip 800ms cubic-bezier(.22,1,.36,1) backwards paused}
@keyframes neutralFade{from{opacity:0}to{opacity:1}}@keyframes neutralClip{from{clip-path:inset(0 20% 0 0)}to{clip-path:inset(0)}}
.ambient{animation:ambient 2s infinite}@keyframes ambient{to{transform:translateX(3px)}}
</style></head><body><div class="ambient">Authored ambience</div><div class="spacer"></div><section id="entrance" class="entrance" data-state="pending">Deferred authored entrance</section><div class="spacer"></div><section class="entrance" data-state="complete">Completed content</section><script>
const observer=new IntersectionObserver(entries=>{for(const entry of entries){if(entry.isIntersecting&&entry.intersectionRatio>=observer.thresholds[0]){
${ startup ? "document.querySelector('meta[name=viewport]').content='width=320,user-scalable=yes';" : '' }
setTimeout(()=>{const effects=entry.target.getAnimations();effects.forEach(effect=>effect.play());Promise.all(effects.map(effect=>effect.finished)).then(()=>{entry.target.dataset.state='complete';${ repeat ? '' : 'observer.unobserve(entry.target);' }});},30);
}${ repeat ? "else if(entry.target.dataset.state==='complete')entry.target.dataset.state='pending';" : '' } }},{threshold:.6,rootMargin:'0px'});
document.querySelectorAll('.entrance').forEach(element=>observer.observe(element));
</script></body></html>`;

it( 'retains each device document’s observed CSS entrance startup contexts through export', async ({ newContext, newPage }) => {

	mkdirSync( '.tmp-test', { recursive: true } );
	const directory = mkdtempSync( join( process.cwd(), '.tmp-test/finite-profiles-' ) );
	const selection: DeviceDocumentSelection = {
		kind: 'device', id: 'neutral-entrances/v1', documents: [ 'desktop', 'tablet' ], defaultDocument: 'desktop',
		rules: [ { userAgent: 'NeutralTablet', document: 'tablet' } ], evidence: 'Request identity selects the source document.',
	};
	try {
		for ( const key of selection.documents ) {
			const context = await newContext( { ...( key === 'tablet' ? devices['iPad (gen 7)'] : {} ), userAgent: key === 'tablet' ? 'NeutralTablet' : 'NeutralDesktop', viewport: { width: 1440, height: 900 } } );
			await context.addInitScript( observeViewportEntrances );
			const source = await context.newPage();
			// Same stable content, but independent profile-specific startup evidence.
			const html = fixture( false ).replace( 'left:740px', 'left:10px' ).replace( 'width=device-width,initial-scale=1', key === 'tablet' ? 'width=980,user-scalable=yes' : 'width=device-width,initial-scale=1' );
			const url = `data:text/html,${ encodeURIComponent( html ) }`;
			await source.goto( url );
			const collector = createReferenceCollector( directory, url, [ url ] );
			await collector.observe( source, url, key, [], { isMobile: key === 'tablet', hasTouch: key === 'tablet' }, { id: key, width: 1440, height: 900, ...( key === 'tablet' ? { device: 'iPad (gen 7)' } : {} ), context: { userAgent: key === 'tablet' ? 'NeutralTablet' : 'NeutralDesktop' }, referenceWidths: [ 390, 768, 1440 ] } );
			await source.evaluate( () => scrollTo( 0, 1100 ) );
			// A slow machine can take longer than any fixed wait to finish the entrance.
			await source.waitForFunction( () => document.getElementById( 'entrance' )!.dataset.state === 'complete' );
			await source.evaluate( () => scrollTo( 0, 0 ) );
			await stampViewportEntrances( source );
			mkdirSync( join( directory, `html-${ key }` ) );
			writeFileSync( join( directory, `html-${ key }/home.html` ), await source.content() );
			await context.close();
		}
		mkdirSync( join( directory, 'screenshots' ) );
		writeFileSync( join( directory, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { 'https://fixture.test/': {
			html: 'html-desktop/home.html', profiles: { tablet: { html: 'html-tablet/home.html' } },
		} } } ) );
		exportWebsiteCapture( { outputDir: directory, sourceUrl: 'https://fixture.test/', platform: 'generic', summary: {}, failures: [], resolveDocumentSelection: () => selection } );
		const portable = readFileSync( join( directory, 'website/index.html' ), 'utf8' );
		for ( const key of selection.documents ) {
			const copy = await newPage( { ...( key === 'tablet' ? devices['iPad (gen 7)'] : {} ), userAgent: key === 'tablet' ? 'NeutralTablet' : 'NeutralDesktop' } );
			for ( const width of [ 390, 768, 1440 ] ) {
				await copy.setViewportSize( { width, height: 900 } );
				await copy.goto( `data:text/html,${ encodeURIComponent( portable ) }` );
				// Full-page reference screenshots must not replace the mobile
				// layout-viewport startup witnesses with their compositor canvas.
				const startup = await copy.locator( ENTRANCE ).evaluate( element => {
					const binding = JSON.parse( element.getAttribute( 'data-blocks-engine-capture-viewport-entrance' )! );
					return binding.startupContexts.some( ( pose: { width: number; height: number } ) =>
						pose.width === document.documentElement.clientWidth && pose.height === document.documentElement.clientHeight );
				} );
				expect( startup, `${ key } at ${ width } startup witness` ).toBe( true );
				await copy.waitForTimeout( 100 );
				expect( await copy.locator( '[data-blocks-engine-capture-viewport-entrance-loss]' ).evaluateAll( elements => elements.map( element => element.getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) ) ), `${ key } at ${ width }` ).toEqual( [] );
				await copy.evaluate( () => scrollTo( 0, 1100 ) );
				await expect.poll( () => pose( copy ), { message: `${ key } at ${ width }`, timeout: 10_000 } ).toMatchObject( { state: 'complete', opacity: '1', effects: [] } );
			}
			await copy.close();
		}
	} finally {  rmSync( directory, { recursive: true, force: true } ); }
}, 90_000 );

/** The shown copy; every copy after the first has a suffixed id. */
const ENTRANCE = ':is(#entrance,[id^="entrance--"]):visible';

const pose = ( page: Page ) => page.locator( ENTRANCE ).evaluate( element => {
	const style = getComputedStyle( element );
	return { opacity: style.opacity, clipPath: style.clipPath, state: element.getAttribute( 'data-state' ), effects: element.getAnimations().map( animation => ( {
		name: ( animation as CSSAnimation ).animationName, state: animation.playState, timeline: animation.timeline === document.timeline,
		timing: animation.effect?.getTiming(), frames: ( animation.effect as KeyframeEffect ).getKeyframes(),
	} ) ) };
} );

async function exportSource( source: Page, directory: string ) {
	await stampViewportEntrances( source );
	for ( const path of [ 'html', 'screenshots' ] ) mkdirSync( join( directory, path ) );
	writeFileSync( join( directory, 'html/home.html' ), await source.content() );
	writeFileSync( join( directory, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { 'https://fixture.test/': { html: 'html/home.html' } } } ) );
	exportWebsiteCapture( { outputDir: directory, sourceUrl: 'https://fixture.test/', platform: 'generic', summary: {}, failures: [] } );
	return readFileSync( join( directory, 'website/index.html' ), 'utf8' );
}

it.for( [ false, true ] )( 'replays actual finite CSS start and completion, scroll/resize and repeated re-entry (%s)', { timeout: 30_000 }, async (repeat, { newPage }) => {

	mkdirSync( '.tmp-test', { recursive: true } );
	const directory = mkdtempSync( join( process.cwd(), '.tmp-test/finite-css-' ) );
	try {
		const source = await newPage( { viewport: { width: 1000, height: 700 } } );
		await source.addInitScript( observeViewportEntrances );
		await source.goto( `data:text/html,${ encodeURIComponent( fixture( repeat ) ) }` );
		await source.evaluate( () => scrollTo( 0, 1100 ) );
		await source.waitForTimeout( 1200 );
		expect( await pose( source ) ).toMatchObject( { state: 'complete', opacity: '1', effects: [] } );
		await source.evaluate( () => scrollTo( 0, 0 ) ); await source.waitForTimeout( 100 );
		const portable = await exportSource( source, directory );
		const binding = JSON.parse( ( await source.locator( '#entrance' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance' ) )! );
		expect( binding.cssAnimations.map( ( effect: {name: string} ) => effect.name ) ).toEqual( [ 'neutralFade', 'neutralClip' ] );
		expect( binding.repeat ).toBe( repeat );
		expect( await source.locator( '.entrance' ).nth( 1 ).getAttribute( 'data-blocks-engine-capture-viewport-entrance' ) ).toBeNull();
		const copy = await newPage( { viewport: { width: 1000, height: 700 } } );
		await copy.goto( `data:text/html,${ encodeURIComponent( portable ) }` );
		await copy.waitForTimeout( 100 ); expect( await pose( copy ) ).toMatchObject( { state: 'pending', opacity: '0' } );
		await copy.setViewportSize( { width: 768, height: 700 } );
		await copy.evaluate( () => scrollTo( 0, 1100 ) ); await copy.waitForTimeout( 100 );
		expect( ( await pose( copy ) ).effects.every( effect => effect.state === 'paused' ) ).toBe( true );
		await copy.evaluate( () => scrollTo( 200, 1100 ) ); await copy.waitForTimeout( 120 );
		expect( ( await pose( copy ) ).effects.map( effect => ( {name: effect.name,state: effect.state,timeline:effect.timeline} ) ) ).toEqual( [
			{ name:'neutralFade',state:'running',timeline:true }, {name:'neutralClip',state:'running',timeline:true},
		] );
		await copy.locator( '#entrance' ).evaluate( element => element.getAnimations().forEach( animation => { animation.pause(); animation.currentTime = 250; } ) );
		const reference = await newPage( { viewport: { width:768,height:700 } } );
		await reference.goto( `data:text/html,${ encodeURIComponent( fixture(repeat) ) }` );
		await reference.evaluate( () => scrollTo(200,1100) ); await reference.waitForTimeout(120);
		await reference.locator('#entrance').evaluate( element => element.getAnimations().forEach( animation => {animation.pause();animation.currentTime=250;} ) );
		expect( await pose(copy) ).toEqual( await pose(reference) );
		const effects = ( await pose( copy ) ).effects;
		expect( effects.map( effect => ( {name:effect.name,timing:effect.timing,frames:effect.frames} ) ) ).toEqual( binding.cssAnimations );
		await copy.locator( '#entrance' ).evaluate( element => element.getAnimations().forEach( animation => animation.play() ) );
		await copy.waitForTimeout( 1000 ); expect( await pose( copy ) ).toMatchObject( { state:'complete',opacity:'1',effects:[] } );
		await copy.evaluate( () => scrollTo( 0, 0 ) ); await copy.waitForTimeout( 120 );
		expect( ( await pose( copy ) ).state ).toBe( repeat ? 'pending' : 'complete' );
		const noScript = await newPage( { javaScriptEnabled:false } );
		await noScript.goto( `data:text/html,${ encodeURIComponent( portable ) }` );
		expect( await pose( noScript ) ).toMatchObject( { state:'complete',opacity:'1',effects:[] } );
	} finally {  if ( ! process.env.DLA_KEEP_DEVICE_EVIDENCE ) rmSync( directory, { recursive:true,force:true } ); }
} );

it( 'retains a real phone startup witness across transient viewport reflow and deferred play', async ({ newContext, newPage }) => {
	 mkdirSync( '.tmp-test', {recursive:true} );
	const directory = mkdtempSync( join( process.cwd(), '.tmp-test/finite-startup-' ) );
	try {
		const context = await newContext( { ...devices['iPhone 17'], viewport:{width:1440,height:900} } );
		await context.addInitScript( observeViewportEntrances );
		const source = await context.newPage(); await source.goto( `data:text/html,${ encodeURIComponent( fixture( false,true ) ) }` );
		await source.waitForTimeout( 1400 );
		expect( await pose( source ) ).toMatchObject( { state:'complete',opacity:'1' } );
		await collectViewportEntranceStartup( source,source );
		const portable = await exportSource( source,directory );
		const copyContext = await newContext( { ...devices['iPhone 17'],viewport:{width:1440,height:900} } );
		const copy = await copyContext.newPage();
		// Keep both unequal-duration effects alive while the runner inspects startup.
		// A wall-clock sleep can outlast the shorter effect under browser/CI load.
		await copy.addInitScript( () => {
			const play = Animation.prototype.play;
			Animation.prototype.play = function () {
				if ( this instanceof CSSAnimation && [ 'neutralFade', 'neutralClip' ].includes( this.animationName ) ) this.playbackRate = 0.001;
				return play.call( this );
			};
		} );
		await copy.goto( `data:text/html,${ encodeURIComponent( portable ) }` );
		await expect.poll( async () => ( await pose( copy ) ).effects.map( effect => ( { name: effect.name, state: effect.state } ) ) ).toEqual( [
			{ name: 'neutralFade', state: 'running' }, { name: 'neutralClip', state: 'running' },
		] );
		await copy.locator( '#entrance' ).evaluate( element => element.getAnimations().forEach( animation => animation.finish() ) );
		await expect.poll( () => pose( copy ) ).toMatchObject( {state:'complete',opacity:'1',effects:[]} );
		expect( await copy.locator( '#entrance' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) ).toBeNull();
		const unknown = await newPage( { ...devices['iPhone 17'],viewport:{width:1200,height:900} } );
		await unknown.goto( `data:text/html,${ encodeURIComponent( portable ) }` );
		expect( await unknown.locator( '#entrance' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) ).toBe( 'CSS startup context was not observed' );
		const measured = await observePage( unknown, `data:text/html,${ encodeURIComponent( portable ) }`,1200,100,null,undefined,undefined,false,true );
		expect( checkMotion(measured,measured).failures?.[0] ).toContain( 'viewport animation lifecycle unproven' );
	} finally {if(!process.env.DLA_KEEP_DEVICE_EVIDENCE)rmSync(directory,{recursive:true,force:true})}
},30_000 );

it( 'rejects altered authored timing even when every named CSS animation is registered', async ({ newPage }) => {
	 mkdirSync('.tmp-test',{recursive:true});
	const directory=mkdtempSync(join(process.cwd(),'.tmp-test/finite-tamper-'));
	try {
		const source=await newPage({viewport:{width:1000,height:700}});await source.addInitScript(observeViewportEntrances);
		await source.goto(`data:text/html,${encodeURIComponent(fixture(false))}`);
		await source.evaluate(()=>scrollTo(0,1100));await source.waitForTimeout(1200);
		const portable=await exportSource(source,directory);
		const copy=await newPage({viewport:{width:1000,height:700}});
		await copy.goto(`data:text/html,${encodeURIComponent(portable.replace('neutralFade 450ms','neutralFade 451ms'))}`);
		await copy.evaluate(()=>scrollTo(0,1100));await copy.waitForTimeout(150);
		// The lost binding never plays; the entrance settles on its after pose
		// instead of leaving content in the hidden pending pose.
		expect(await pose(copy)).toMatchObject({state:'complete',opacity:'1',effects:[]});
		expect(await copy.locator('#entrance').getAttribute('data-blocks-engine-capture-viewport-entrance-loss')).toBe('authored paused CSS animation binding changed');
	} finally {if(!process.env.DLA_KEEP_DEVICE_EVIDENCE)rmSync(directory,{recursive:true,force:true})}
},15_000 );

it( 'replays a binding whose keyframe properties another engine enumerated in a different order', async ({ newPage }) => {
	 mkdirSync( '.tmp-test', { recursive: true } );
	const directory = mkdtempSync( join( process.cwd(), '.tmp-test/finite-order-' ) );
	try {
		const source = await newPage( { viewport: { width: 1000, height: 700 } } ); await source.addInitScript( observeViewportEntrances );
		await source.goto( `data:text/html,${ encodeURIComponent( fixture( false ) ) }` );
		await source.evaluate( () => scrollTo( 0, 1100 ) ); await source.waitForTimeout( 1200 );
		const $ = cheerio.load( await exportSource( source, directory ) );
		const entrance = $( '#entrance' );
		const binding = JSON.parse( entrance.attr( 'data-blocks-engine-capture-viewport-entrance' )! );
		const reversed = ( value: object ) => Object.fromEntries( Object.entries( value ).reverse() );
		binding.cssAnimations = binding.cssAnimations.map( ( effect: { timing: object; frames: object[] } ) => reversed( { ...effect, timing: reversed( effect.timing ), frames: effect.frames.map( reversed ) } ) );
		entrance.attr( 'data-blocks-engine-capture-viewport-entrance', JSON.stringify( binding ) );
		const copy = await newPage( { viewport: { width: 1000, height: 700 } } );
		await copy.goto( `data:text/html,${ encodeURIComponent( $.html() ) }` );
		await copy.evaluate( () => scrollTo( 0, 1100 ) ); await copy.waitForTimeout( 1200 );
		expect( await copy.locator( '#entrance' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) ).toBeNull();
		expect( await pose( copy ) ).toMatchObject( { state: 'complete', opacity: '1', effects: [] } );
	} finally {  if ( ! process.env.DLA_KEEP_DEVICE_EVIDENCE ) rmSync( directory, { recursive: true, force: true } ); }
}, 15_000 );

it( 'replays a binding whose lengths serialize at a different precision and settles a binding that moved', async ({ newPage }) => {
	// The source's fractional custom property (177.140625px) reads back as
	// 177.141px; the copy rounds it to 177.14px. That is not a changed binding.
	const timing = { delay: 0, direction: 'normal', duration: 300, easing: 'linear', endDelay: 0, fill: 'backwards', iterationStart: 0, iterations: 1 };
	const frames = [ { offset: 0, easing: 'linear', composite: 'auto', transform: 'translate(177.141px)', computedOffset: 0 }, { offset: 1, easing: 'linear', composite: 'auto', transform: 'translate(0px)', computedOffset: 1 } ];
	const evidence = JSON.stringify( { attributes: { 'data-interact-enter': { before: null, after: 'done' } }, threshold: [ 0.15 ], rootMargin: '0px 0px 0px 0px', repeat: false, cssAnimations: [ { name: 'glide', timing, frames } ] } );
	// The same entrance captured at another width, where the source measured `--motion-left`.
	const measured = JSON.stringify( { ...JSON.parse( evidence ), customProperties: [ '--motion-left' ], cssAnimations: [ { name: 'glide', timing, frames: [ { ...frames[ 0 ], transform: 'translate(617px)' }, frames[ 1 ] ] } ] } );
	const page = await newPage( { viewport: { width: 1000, height: 700 } } );
	await page.setContent( withViewportEntrances( `<!doctype html><html><head><style>
@keyframes glide{from{transform:translate(var(--motion-left))}to{transform:translate(0)}}
.entrance{--motion-left:177.14px;height:80px}.entrance:not([data-interact-enter]){visibility:hidden}
#rounded:not([data-interact-enter=done]),#measured:not([data-interact-enter=done]),#retimed:not([data-interact-enter=done]),#moved:not([data-interact-enter=done])>span{display:block;animation:glide .3s linear backwards paused}
</style></head><body><div id="rounded" class="entrance" data-blocks-engine-capture-viewport-entrance='${ evidence }'>Rounded</div>
<div id="moved" class="entrance" data-blocks-engine-capture-viewport-entrance='${ evidence }'><span>Moved</span></div>
<div id="measured" class="entrance" data-blocks-engine-capture-viewport-entrance='${ measured }'>Measured</div>
<div id="retimed" class="entrance" data-blocks-engine-capture-viewport-entrance='${ measured.replace( '"duration":300', '"duration":301' ) }'>Retimed</div></body></html>` ) );
	const entered = ( id: string ) => page.locator( id ).evaluate( node => ( { visibility: getComputedStyle( node ).visibility, enter: node.getAttribute( 'data-interact-enter' ), loss: node.getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) } ) );
	await expect.poll( () => entered( '#rounded' ) ).toEqual( { visibility: 'visible', enter: 'done', loss: null } );
	await expect.poll( () => entered( '#measured' ) ).toEqual( { visibility: 'visible', enter: 'done', loss: null } );
	expect( ( await entered( '#retimed' ) ).loss ).toBe( 'authored paused CSS animation binding changed' );
	expect( await entered( '#moved' ) ).toEqual( { visibility: 'visible', enter: 'done', loss: 'authored paused CSS animation binding changed' } );
}, 15_000 );

it( 'does not spend the visit budget waiting on replays that already lost their binding', async ({ newPage }) => {
	const timing = { delay: 0, direction: 'normal', duration: 50, easing: 'linear', endDelay: 0, fill: 'backwards', iterationStart: 0, iterations: 1 };
	const evidence = ( from: string ) => JSON.stringify( { attributes: { 'data-enter': { before: null, after: 'done' } }, threshold: [ 0.15 ], rootMargin: '0px', repeat: false, cssAnimations: [ { name: 'glide', timing, frames: [ { offset: 0, easing: 'linear', composite: 'auto', transform: from, computedOffset: 0 }, { offset: 1, easing: 'linear', composite: 'auto', transform: 'translate(0px)', computedOffset: 1 } ] } ] } );
	// Seven 500ms waits outlast the 3s budget, so the last entrance would never be visited.
	const lost = Array.from( { length: 7 }, ( _, index ) => `<p id="lost${ index }" data-blocks-engine-capture-viewport-entrance='${ evidence( 'translate(9px)' ) }'>Lost</p>` ).join( '' );
	const page = await newPage( { viewport: { width: 1000, height: 700 } } );
	await page.addInitScript( observeViewportEntrances );
	await page.goto( `data:text/html,${ encodeURIComponent( withViewportEntrances( `<!doctype html><html><head><style>@keyframes glide{from{transform:translate(5px)}to{transform:translate(0px)}}
p{height:80px;margin:1500px 0}p:not([data-enter=done]){animation:glide 50ms linear backwards paused}</style></head><body>${ lost }<p id="last" data-blocks-engine-capture-viewport-entrance='${ evidence( 'translate(5px)' ) }'>Last</p></body></html>` ) ) }` );
	await visitPendingCssEntrances( page, true );
	await expect.poll( () => page.locator( '#last' ).evaluate( node => [ node.getAttribute( 'data-enter' ), node.getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) ] ) ).toEqual( [ 'done', null ] );
	expect( await page.locator( '#lost6' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) ).toBe( 'authored paused CSS animation binding changed' );
}, 15_000 );

it( 'sees every entrance of a slowly rendering copy start', async ({ newPage }) => {
	const timing = { delay: 0, direction: 'normal', duration: 50, easing: 'linear', endDelay: 0, fill: 'backwards', iterationStart: 0, iterations: 1 };
	const evidence = JSON.stringify( { attributes: { 'data-enter': { before: null, after: 'done' } }, threshold: [ 0.15 ], rootMargin: '0px', repeat: false, cssAnimations: [ { name: 'glide', timing, frames: [ { offset: 0, easing: 'linear', composite: 'auto', transform: 'translate(5px)', computedOffset: 0 }, { offset: 1, easing: 'linear', composite: 'auto', transform: 'translate(0px)', computedOffset: 1 } ] } ] } );
	const entrances = Array.from( { length: 8 }, ( _, index ) => `<p id="e${ index }" data-blocks-engine-capture-viewport-entrance='${ evidence }'>Entrance</p>` ).join( '' );
	const page = await newPage( { viewport: { width: 1000, height: 700 } } );
	await page.addInitScript( observeViewportEntrances );
	await page.goto( `data:text/html,${ encodeURIComponent( withViewportEntrances( `<!doctype html><html><head><style>@keyframes glide{from{transform:translate(5px)}to{transform:translate(0px)}}
p{height:80px;margin:1500px 0}p:not([data-enter=done]){animation:glide 50ms linear backwards paused}</style></head><body>${ entrances }</body></html>` ) ) }` );
	// Every frame costs 350ms, so a 500ms visit covers one or two.
	await page.evaluate( () => { const slow = () => { const until = performance.now() + 350; while ( performance.now() < until ); requestAnimationFrame( slow ); }; requestAnimationFrame( slow ); } );
	await visitPendingCssEntrances( page, true );
	expect( await page.locator( 'p' ).evaluateAll( nodes => nodes.map( node => node.getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) ).filter( Boolean ) ) ).toEqual( [] );
}, 40_000 );

it( 'replays entrances once a stylesheet switched on by script has applied', async ({ newPage }) => {
	const timing = { delay: 0, direction: 'normal', duration: 50, easing: 'linear', endDelay: 0, fill: 'backwards', iterationStart: 0, iterations: 1 };
	const evidence = JSON.stringify( { attributes: { 'data-enter': { before: null, after: 'done' } }, threshold: [ 0.15 ], rootMargin: '0px', repeat: false, cssAnimations: [ { name: 'glide', timing, frames: [ { offset: 0, easing: 'linear', composite: 'auto', transform: 'translate(5px)', computedOffset: 0 }, { offset: 1, easing: 'linear', composite: 'auto', transform: 'translate(0px)', computedOffset: 1 } ] } ] } );
	const page = await newPage( { viewport: { width: 400, height: 700 } } );
	await page.addInitScript( observeViewportEntrances );
	await page.route( 'https://fixture.test/**', async route => {
		if ( route.request().url().endsWith( '.css' ) ) {
			await new Promise( resolve => setTimeout( resolve, 400 ) );
			return route.fulfill( { contentType: 'text/css', body: '@keyframes glide{from{transform:translate(5px)}to{transform:translate(0px)}}p:not([data-enter=done]){animation:glide 50ms linear backwards paused}' } );
		}
		// `#aside` is beyond the right edge, where the vertical sweep never brings it into view.
		return route.fulfill( { contentType: 'text/html', body: withViewportEntrances( `<!doctype html><html><head><style>body{margin:0;width:980px}p{height:80px;width:200px}#aside{margin-left:700px}</style>
<link rel="stylesheet" href="/device.css" media="not all"><script>document.querySelector('link').media='all'</script></head><body>
<p id="shown" data-blocks-engine-capture-viewport-entrance='${ evidence }'>Shown</p><p id="aside" data-blocks-engine-capture-viewport-entrance='${ evidence }'>Aside</p></body></html>` ) } );
	} );
	await page.goto( 'https://fixture.test/' );
	const entered = ( id: string ) => page.locator( id ).evaluate( node => [ node.getAttribute( 'data-enter' ), node.getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ), node.getAnimations().length ] );
	await expect.poll( () => entered( '#shown' ) ).toEqual( [ 'done', null, 0 ] );
	expect( await entered( '#aside' ) ).toEqual( [ null, null, 1 ] );
	expect( await visitPendingCssEntrances( page, true ) ).toBe( true );
	await expect.poll( () => entered( '#aside' ) ).toEqual( [ 'done', null, 0 ] );
}, 15_000 );

it( 'settles an in-view entrance whose lost binding never played and still reports the loss', async ({ newPage }) => {
	 mkdirSync( '.tmp-test', { recursive: true } );
	const directory = mkdtempSync( join( process.cwd(), '.tmp-test/finite-unrevealed-' ) );
	try {
		const source = await newPage( { viewport: { width: 1000, height: 700 } } ); await source.addInitScript( observeViewportEntrances );
		await source.goto( `data:text/html,${ encodeURIComponent( fixture( false, true ) ) }` ); await source.waitForTimeout( 1200 );
		const portable = await exportSource( source, directory );
		for ( const [ html, losses ] of [ [ portable, [] ], [ portable.replace( 'neutralFade 450ms', 'neutralFade 451ms' ), [ 'entrance: authored paused CSS animation binding changed' ] ] ] as const ) {
			const page = await newPage( { viewport: { width: 1000, height: 700 } } );
			const measured = await observePage( page, `data:text/html,${ encodeURIComponent( html ) }`, 1000, 1500, null, undefined, undefined, false, true );
			// A lost binding settles visible, so what is measured is the entered pose.
			expect( measured.entranceUnrevealed ).toEqual( [] );
			expect( measured.entranceLosses ).toEqual( losses );
		}
	} finally {  if ( ! process.env.DLA_KEEP_DEVICE_EVIDENCE ) rmSync( directory, { recursive: true, force: true } ); }
}, 30_000 );

it( 'keeps cancelled source motion and unwitnessed pending lifecycles explicitly unproven', async ({ newPage }) => {

	{
		const page=await newPage({viewport:{width:1000,height:700}});await page.addInitScript(observeViewportEntrances);
		await page.goto(`data:text/html,${encodeURIComponent(fixture(false))}`);
		await stampViewportEntrances(page);
		expect(await page.locator('#entrance').getAttribute('data-blocks-engine-capture-viewport-entrance-loss')).toBe('CSS viewport lifecycle was not observed');
		await page.evaluate(()=>scrollTo(0,1100));await page.waitForTimeout(150);
		await page.locator('#entrance').evaluate(e=>e.getAnimations().forEach(a=>a.cancel()));
		await page.waitForTimeout(50);await stampViewportEntrances(page);
		expect(await page.locator('#entrance').getAttribute('data-blocks-engine-capture-viewport-entrance')).toBeNull();
		expect(await page.locator('#entrance').getAttribute('data-blocks-engine-capture-viewport-entrance-loss')).toBe('Source CSS animation was cancelled before completion');
	}
},15_000 );

it( 'exports an entrance beyond the side of the page as shown, and still reports one that is on the page', async ({ newPage }) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const directory = mkdtempSync( join( process.cwd(), '.tmp-test/finite-offside-' ) );
	try {
		// Clipped sideways, so no scroll brings `#entrance` (left of 1400px) into a
		// 1000px page. `#stalled` is on the page, but its source never plays it.
		const html = fixture( false ).replace( 'body{margin:0;width:980px}', 'body{margin:0;width:980px;overflow-x:clip}html{overflow-x:clip}' ).replace( 'left:740px', 'left:1400px' )
			.replace( '<script>', '<section id="stalled" class="entrance" style="left:10px" data-state="pending">Stalled</section><script>' )
			.replace( 'entries=>{for(const entry of entries){if(', "entries=>{for(const entry of entries){if(entry.target.id!=='stalled'&&" );
		const source = await newPage( { viewport: { width: 1000, height: 700 } } ); await source.addInitScript( observeViewportEntrances );
		await source.goto( `data:text/html,${ encodeURIComponent( html ) }` );
		await visitPendingCssEntrances( source );
		const portable = await exportSource( source, directory );
		const page = await newPage( { viewport: { width: 1000, height: 700 } } );
		const measured = await observePage( page, `data:text/html,${ encodeURIComponent( portable ) }`, 1000, 500, null, undefined, undefined, false, true );
		expect( measured.entranceUnrevealed ).toEqual( [ 'stalled: CSS viewport lifecycle was not observed' ] );
		expect( await page.locator( '#entrance' ).evaluate( element => [ getComputedStyle( element ).opacity, element.getAnimations().length ] ) ).toEqual( [ '1', 0 ] );
	} finally { if ( ! process.env.DLA_KEEP_DEVICE_EVIDENCE ) rmSync( directory, { recursive: true, force: true } ); }
}, 30_000 );

it( 'leaves no entrance marks on content whose menu was closed before the entrance ended', async ( { newPage } ) => {
	const page = await newPage( { viewport: { width: 390, height: 844 } } );
	await page.addInitScript( observeViewportEntrances );
	await page.goto( 'about:blank' );
	await page.setContent( `<style>
		#menu{display:none;position:fixed;inset:0} #menu.open{display:block}
		@keyframes appear{from{opacity:0}to{opacity:1}}
		#panel:not([data-motion-enter="done"]){animation:appear 1200ms linear backwards paused}
	</style><p>Page</p><div id="menu"><div id="panel" data-panel="main">Menu panel</div></div><script>
		const panel = document.querySelector( '#panel' );
		new IntersectionObserver( entries => entries.forEach( entry => {
			if ( ! entry.isIntersecting ) return;
			const effect = panel.getAnimations()[ 0 ];
			const done = () => { panel.dataset.motionEnter = 'done'; };
			effect.play(); effect.finished.then( done, done ); window.played = true;
		} ), { threshold: .15 } ).observe( panel );
	</script>` );
	// The observer the page attached while the menu was closed saw no entrance; a
	// menu script attaches one again whenever it opens.
	await page.evaluate( () => {
		document.querySelector( '#menu' )!.classList.add( 'open' );
		const panel = document.querySelector<HTMLElement>( '#panel' )!;
		new IntersectionObserver( () => {} , { threshold: .15 } ).observe( panel );
	} );
	await page.waitForFunction( () => ( window as typeof window & { played?: boolean } ).played );
	await page.evaluate( () => document.querySelector( '#menu' )!.classList.remove( 'open' ) );
	await page.waitForFunction( () => document.querySelector<HTMLElement>( '#panel' )!.dataset.motionEnter === 'done' );
	const live = '<div id="panel" data-panel="main" data-motion-enter="done">Menu panel</div>';
	const saved = async () => cheerio.load( await capturePageHtml( page ) )( '#panel' );
	const closed = await saved();
	expect( closed.attr( 'data-motion-enter' ) ).toBeUndefined();
	expect( closed.attr( 'data-blocks-engine-capture-viewport-entrance-loss' ) ).toBeUndefined();
	// The source plays the entrance once. A reopened menu shows its panel by the
	// mark, so saving the closed page must not take it off the live one.
	expect( await page.locator( '#panel' ).evaluate( element => {
		const copy = element.cloneNode( true ) as Element;
		copy.removeAttribute( 'data-blocks-engine-node-id' );
		return copy.outerHTML;
	} ) ).toBe( live );
	await page.evaluate( () => document.querySelector( '#menu' )!.classList.add( 'open' ) );
	expect( await page.locator( '#panel' ).evaluate( element => getComputedStyle( element ).opacity ) ).toBe( '1' );
	const open = await saved();
	expect( open.attr( 'data-motion-enter' ) ).toBe( 'done' );
	expect( open.attr( 'data-blocks-engine-capture-viewport-entrance-loss' ) ).toBeUndefined();
} );

it( 'exports an entrance the source cancelled before it started as its visible resting pose', async ({ newPage }) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const directory = mkdtempSync( join( process.cwd(), '.tmp-test/finite-withdrawn-' ) );
	try {
		// A play-once-per-session runtime: on a later load the observer cancels the
		// pending animations instead of playing them, and marks nothing.
		const once = fixture( false, true ).replace( /const effects=.*?\}\);\},30\);/, 'entry.target.getAnimations().forEach(effect=>effect.cancel());observer.unobserve(entry.target);},30);' );
		expect( once ).toContain( 'effect.cancel()' );
		const source = await newPage( { viewport: { width: 1000, height: 700 } } ); await source.addInitScript( observeViewportEntrances );
		await source.goto( `data:text/html,${ encodeURIComponent( once ) }` ); await source.waitForTimeout( 500 );
		expect( await source.locator( '#entrance' ).evaluate( element => getComputedStyle( element ).opacity ) ).toBe( '1' );
		const portable = await exportSource( source, directory );
		const page = await newPage( { viewport: { width: 1000, height: 700 } } );
		const measured = await observePage( page, `data:text/html,${ encodeURIComponent( portable ) }`, 1000, 500, null, undefined, undefined, false, true );
		expect( measured.entranceLosses ).toEqual( [] );
		expect( measured.entranceUnrevealed ).toEqual( [] );
		expect( await page.locator( '#entrance' ).evaluate( element => [ getComputedStyle( element ).opacity, element.getAnimations().length ] ) ).toEqual( [ '1', 0 ] );
		// The authored animation starting over is a new pending entrance, not a settled one.
		await source.locator( '#entrance' ).evaluate( ( element: HTMLElement ) => { element.style.removeProperty( 'animation-name' ); element.style.display = 'none'; void element.offsetWidth; element.style.display = ''; void element.offsetWidth; } );
		await stampViewportEntrances( source );
		expect( await source.locator( '#entrance' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) ).toBe( 'CSS viewport lifecycle was not observed' );
	} finally { rmSync( directory, { recursive: true, force: true } ); }
}, 30_000 );

it( 'exposes missing terminal lifecycle evidence without manufacturing completion', async ({ newPage }) => {

	{
		const page = await newPage( {viewport:{width:1000,height:700}} ); await page.addInitScript(observeViewportEntrances);
		await page.goto(`data:text/html,${encodeURIComponent(fixture(false).replace("entry.target.dataset.state='complete';",''))}`);
		await page.evaluate(()=>scrollTo(0,1100));await page.waitForTimeout(1200);await stampViewportEntrances(page);
		expect(await page.locator('#entrance').getAttribute('data-blocks-engine-capture-viewport-entrance')).toBeNull();
		expect(await page.locator('#entrance').getAttribute('data-blocks-engine-capture-viewport-entrance-loss')).toBe('CSS entrance has no observed terminal attribute switch');
	}
},15_000 );

it( 'keeps animation object identity when a same-name sibling disappears during the scroll probe', async ({ newPage }) => {

	{
		const page = await newPage( { viewport:{ width:1000,height:700 } } );
		const html = '<style>body{height:4000px}.effect{animation:same 2s both paused}@keyframes same{from{opacity:.2}to{opacity:1}}</style><div id="first" class="effect">First</div><div class="effect">Still paused</div>';
		const observation = await observePage( page, `data:text/html,${ encodeURIComponent(html) }`, 1000,0,null,undefined,async () => {
			await page.evaluate( () => {
				document.getElementById('first')!.getAnimations()[0]!.currentTime=200;
				addEventListener('scroll',()=>document.getElementById('first')!.remove(),{once:true});
			} );
		} );
		expect( observation.animations ).toEqual( ['same','same'] );
		expect( observation.responsiveAnimations ).toEqual( [] );
	}
},30_000 );
