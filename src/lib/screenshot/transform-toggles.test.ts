import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureWebsite } from '../../index.js';
import { readResolvedPage } from '../site-includes.js';
import type { CapturedComponent } from './component-states.js';

/** `swing`: a pointer-only card a frame loop turns, never quite still while it is captured. */
const cards = [
	{ id: 'swing', mode: 'swing', status: 'captured', poses: [ 'rotateY(0deg)', 'rotateY(180deg)' ] },
	{ id: 'plain', mode: 'click', status: 'captured', poses: [ 'rotateY(0deg)', 'rotateY(180deg)' ] },
	// Turns once and never back, so its resting pose cannot be restored.
	{ id: 'one-way', mode: 'stuck', status: 'partial' },
	{ id: 'still', mode: 'none', status: undefined },
];

const source = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>
body{margin:0;padding:20px}.hang{width:240px;margin:20px;transform-origin:50% 0}.card{perspective:900px;cursor:pointer}
.turn{position:relative;height:160px;transform-style:preserve-3d}
.side{position:absolute;inset:0;padding:12px;backface-visibility:hidden;background:#dde6f0}.back{transform:rotateY(180deg);background:#f0e6dd}
</style></head><body><main><h1>Cards</h1>
${ cards.map( ( { id, mode } ) => `<div class="hang" id="${ id }" data-mode="${ mode }"><div class="card" role="button" tabindex="0" aria-label="${ id } card"><div class="turn" style="transform:rotateY(0deg)">
<div class="side"><h2>${ id } front</h2></div><div class="side back"><p>${ id } back</p><p><a href="#more">More</a></p></div></div></div></div>` ).join( '\n' ) }
<p id="more">More text</p></main><script>
for (const hang of document.querySelectorAll('.hang')) {
	const card = hang.firstElementChild, turn = card.firstElementChild, mode = hang.dataset.mode;
	let goal = 0;
	const toggle = () => { goal = goal && mode !== 'stuck' ? 0 : 180; if (mode !== 'swing') turn.style.transform = 'rotateY(' + goal + 'deg)'; };
	if (mode === 'click' || mode === 'stuck') card.addEventListener('click', event => { if (!event.target.closest('a')) toggle(); });
	if (mode !== 'swing') continue;
	let at = 0, down = 0, swing = 0;
	const start = performance.now();
	(function frame(now) {
		swing = .08 * Math.exp((start - now) / 60000) * Math.cos((now - start) / 270);
		at += (goal - at) * .15; if (Math.abs(goal - at) < .3) at = goal;
		hang.style.transform = 'rotate(' + swing + 'rad)';
		turn.style.transform = 'rotateY(' + (at + swing * 30) + 'deg)';
		requestAnimationFrame(frame);
	})(start);
	card.addEventListener('pointerdown', event => { down = event.target.closest('a') ? 0 : event.timeStamp; });
	card.addEventListener('pointerup', event => { if (down && event.timeStamp - down < 400) toggle(); });
}
</script></body></html>`;

// One pipeline pass for every card.
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'exports a card that a press turns over, reachable by pointer and keyboard', async ( { serve, newPage } ) => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const root = mkdtempSync( join( parent, 'transform-toggles-' ) );
	let body = source;
	const { server } = await serve( ( request, response ) => {
		if ( request.url !== '/' ) { response.statusCode = 404; response.end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( body );
	} );
	const url = `http://127.0.0.1:${ ( server.address() as AddressInfo ).port }/`;
	try {
		await captureWebsite( { url, outputDir: root, captureImages: false, trustedOrigins: [ url ], learnFluid: false }, {
			findAdapter: () => ( { id: 'card-fixture', detect: () => true, discover: async () => ( { urls: [ { url } ] } ) } ),
		} );
		const { components } = ( JSON.parse( readFileSync( join( root, 'interaction-states.json' ), 'utf8' ) ) as { pages: Array< { components: CapturedComponent[] } > } ).pages[ 0 ]!;
		body = readResolvedPage( join( root, 'website' ), join( root, 'website/index.html' ) );
		for ( const width of [ 1440, 390 ] ) {
			const page = await newPage( { viewport: { width, height: 900 } } );
			await page.goto( url );
			for ( const [ index, { id, status, poses } ] of cards.entries() ) {
				const label = `${ id } at ${ width }`;
				const component = components.find( node => node.selector.startsWith( `body > main:nth-of-type(1) > div:nth-of-type(${ index + 1 })` ) );
				expect( [ component?.status, component?.transformToggle?.poses ], label ).toEqual( [ status, poses ] );
				const card = page.locator( `#${ id } .card` );
				/** The face a visitor sees: the one under the card's centre. */
				const shown = () => card.evaluate( node => {
					node.scrollIntoView( { block: 'center' } );
					const box = node.getBoundingClientRect();
					return document.elementFromPoint( box.x + box.width / 2, box.y + box.height * 0.8 )?.closest( '.side' )?.classList.contains( 'back' ) ? 'back' : 'front';
				} );
				const turned = status === 'captured' ? 'back' : 'front';
				expect( await shown(), label ).toBe( 'front' );
				await card.click( { position: { x: 120, y: 130 } } );
				await expect.poll( shown, { message: label } ).toBe( turned );
				await card.press( 'Enter' );
				await expect.poll( shown, { message: label } ).toBe( 'front' );
				await card.press( ' ' );
				await expect.poll( shown, { message: label } ).toBe( turned );
				if ( turned === 'front' ) continue;
				await page.waitForTimeout( 700 );
				// A link on the face keeps its own activation.
				await card.locator( 'a' ).click();
				await page.waitForTimeout( 700 );
				expect( await shown(), label ).toBe( 'back' );
			}
		}
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 240_000 );
