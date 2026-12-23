import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { settleScriptMotion } from './screenshot/capture-state.js';
import { observeViewportEntrances, stampViewportEntrances } from './viewport-entrances.js';

/**
 * Scroll-scrub evidence versus a one-shot script entrance. The page writes two
 * inline properties per tick, as animation runtimes do, and `tick()` stands in
 * for a rendered frame, so the pairing of scrolls and frames is exact instead
 * of depending on machine load.
 */
const documentHtml = ( script: string ) => `<!doctype html><style>body{margin:0;height:6000px}#card{position:absolute;top:1500px;width:300px;height:100px}</style>
<div id="card" style="opacity: 0;">Card</div><script>const card=document.getElementById('card');${ script }</script>`;

const ENTRANCE = `let step=0;window.tick=()=>{if(step>=10)return;step++;const p=step/10;
	card.style.opacity=String(p*p);card.style.transform='translateY('+300*(1-p*p)+'px)';};`;
const SCRUB = `window.tick=()=>{const p=Math.max(0,Math.min(1,(scrollY-800)/400));
	card.style.opacity=String(p);card.style.transform='translateY('+300*(1-p)+'px)';};`;

describe( 'inline pose of elements animated while the page scrolls', () => {
	let browser: Browser;
	beforeAll( async () => { browser = await chromium.launch(); } );
	afterAll( async () => { await browser.close(); } );

	const open = async ( script: string ): Promise<Page> => {
		const page = await browser.newPage( { viewport: { width: 1000, height: 800 } } );
		await page.addInitScript( observeViewportEntrances );
		await page.route( 'http://fixture.test/', route => route.fulfill( { contentType: 'text/html', body: documentHtml( script ) } ) );
		await page.goto( 'http://fixture.test/' );
		return page;
	};
	/** One animation tick per scroll: a slow renderer under a lazy-load sweep. */
	const sweep = async ( page: Page, positions: number[] ) => page.evaluate( async positions => {
		for ( const top of positions ) {
			const scrolled = new Promise( resolve => addEventListener( 'scroll', resolve, { once: true } ) );
			window.scrollTo( { top, behavior: 'instant' } );
			await scrolled;
			( window as unknown as { tick(): void } ).tick();
			await Promise.resolve();
		}
	}, positions );
	const pose = ( page: Page ) => page.evaluate( () => {
		const { opacity, transform } = document.getElementById( 'card' )!.style;
		return { opacity, transform };
	} );

	it( 'keeps the finished pose of an entrance whose frames all fell next to a scroll', async () => {
		const page = await open( ENTRANCE );
		await sweep( page, [ 1000, 1200, 1700, 2200, 2700, 3200, 3700, 4200, 4700, 5200, 0 ] );
		expect( await pose( page ) ).toEqual( { opacity: '1', transform: 'translateY(0px)' } );
		await stampViewportEntrances( page );
		expect( await pose( page ) ).toEqual( { opacity: '1', transform: 'translateY(0px)' } );
		await page.close();
	} );

	it( 'still restores the in-view pose of a style that follows scroll position', async () => {
		const page = await open( SCRUB );
		await sweep( page, [ 700, 1000, 1200, 1700, 2200, 1000, 700, 0 ] );
		expect( ( await pose( page ) ).opacity ).toBe( '0' );
		await stampViewportEntrances( page );
		expect( Number( ( await pose( page ) ).opacity ) ).toBeGreaterThan( 0 );
		await page.close();
	} );

	// Short budgets keep these fast; the rule is the same at capture's own.
	const FADE = ( ms: number ) => `const from=performance.now();const fade=()=>{const p=Math.min(1,(performance.now()-from)/${ ms });
		card.style.opacity=String(p);if(p<1)requestAnimationFrame(fade)};requestAnimationFrame(fade);`;
	const settle = async ( script: string ) => {
		const page = await open( script );
		const started = Date.now();
		const outcome = await settleScriptMotion( page, 400, 3_000 );
		const result = { outcome, ms: Date.now() - started, ...await pose( page ) };
		await page.close();
		return result;
	};

	it( 'waits past the budget for an entrance that is still fading in', async () => {
		const { outcome, opacity } = await settle( FADE( 1_500 ) );
		expect( opacity ).toBe( '1' );
		expect( outcome.fading ).toBeUndefined();
	} );

	it( 'names an entrance that outlasts the extension', async () => {
		const { outcome } = await settle( FADE( 60_000 ) );
		expect( outcome ).toMatchObject( { quiet: false, fading: [ expect.stringContaining( 'card' ) ] } );
	} );

	it( 'does not extend the wait for endless motion, a resting partial opacity or hidden content', async () => {
		const { outcome, ms, opacity } = await settle( `card.style.opacity='0.4';
			document.body.insertAdjacentHTML('beforeend','<div id="hidden" style="opacity:0"></div><div id="loop"></div><div id="pulse"></div>');
			const loop=()=>{const t=performance.now();document.getElementById('loop').style.transform='translateX('+t%500+'px)';
			document.getElementById('pulse').style.opacity=String(Math.abs(Math.sin(t/60)));requestAnimationFrame(loop)};requestAnimationFrame(loop);` );
		expect( outcome ).toEqual( { swept: false, quiet: false } );
		expect( opacity ).toBe( '0.4' );
		expect( ms ).toBeLessThan( 2_500 );
	} );

	it( 'does not wait on a page without script motion', async () => {
		const { outcome, ms, opacity } = await settle( '' );
		expect( outcome ).toEqual( { swept: false, quiet: true } );
		expect( opacity ).toBe( '0' );
		expect( ms ).toBeLessThan( 400 );
	} );
} );
