import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { observePage } from './check.js';
import { attributedPixelRegionFailures } from './evidence.js';
import { checkLayoutGeometry } from './rendered-contract-checks.js';
import { scoreViewport } from './score.js';

/** Whitespace paints nothing, so a page's text is measured by its glyphs. */
const glyphs = ( text: string ) => text.replace( /\s+/g, '' ).length;
const skipped = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );
describe.skipIf( skipped )( 'rendered text range visibility', () => {
	it( 'excludes zero-font and empty rectangular clips while preserving prose, duplicates and styled descendants', async ({ newPage }) => {

		{
			for ( const width of [ 390, 768, 1440 ] ) {
				const page = await newPage( { viewport: { width, height: 900 } } );
				const visible = '<p>Ordinary hero copy.</p><p>Repeated label</p><p>Repeated label</p><p>Contact paragraph stays.</p><p>Visible descendant</p>';
				await page.setContent( visible );
				const source = await observePage( page, page.url(), width, 0, null, undefined, undefined, true, true );
				await page.setContent( `<style>
					.zero { font-size:0; line-height:0 }
					.legacy { position:absolute; width:200px; height:30px; clip:rect(0px,0px,0px,0px) }
					.inset { position:absolute; width:200px; height:30px; clip-path:inset(50%) }
					.tiny { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%) }
					.drawer { position:absolute; top:80px; opacity:0; pointer-events:none }
					.skip { position:absolute; left:-999px; top:8px }
					.above { position:absolute; top:-200px }
				</style><a class="skip" href="#main">Off-canvas skip link</a><span class="above">Above the document</span><nav class="drawer"><a href="/a">Closed drawer link</a></nav><span class="zero">Repeated label</span>${ visible.replace( '<p>Visible descendant</p>', '<div class="zero">Unpainted parent<span style="font-size:16px;line-height:normal">Visible descendant</span></div>' ) }
				<span class="zero">Extra accessible name</span><span class="legacy">Legacy clip name</span>
				<span class="inset">Inset clip name</span><span class="tiny">Tiny clip name</span>` );
				const candidate = await observePage( page, page.url(), width, 0, null, undefined, undefined, true, true );
				expect( candidate.textChars ).toBe( source.textChars );
				const keys = candidate.typography?.map( run => run.key ) ?? [];
				expect( keys ).toContain( 'Visible descendant' );
				expect( keys ).not.toContain( 'Inset clip name' );
				expect( keys ).not.toContain( 'Legacy clip name' );
				expect( keys ).not.toContain( 'Closed drawer link' );
				expect( keys ).not.toContain( 'Off-canvas skip link' );
				await page.close();
			}
		}
	}, 60_000 );

	it( 'counts details panel text and typography only when open', async ({ newPage }) => {
		const width = 390;
		const page = await newPage( { viewport: { width, height: 900 } } );
		for ( const open of [ false, true ] ) {
			// The closed panel's Email is absent from innerText. Matching it to the
			// visible label would skip over the clipped Post title in the search.
			await page.setContent( `<details${ open ? ' open' : '' }><summary>Share</summary><ul><li>Facebook</li><li>Email</li></ul></details>
				<a>Read more<span style="position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)">: Post title</span></a>
				<p><label>Email</label></p>` );
			const observation = await observePage( page, page.url(), width, 0, null, undefined, undefined, true, true );
			const expected = open ? [ 'Share', 'Facebook', 'Email', 'Read more', 'Email' ] : [ 'Share', 'Read more', 'Email' ];
			expect( observation.textChars ).toBe( glyphs( expected.join( ' ' ) ) );
			expect( observation.typography?.map( run => run.key ) ).toEqual( expected );
		}
	}, 30_000 );

	it( 'counts text below the fold inside a pinned device-document wrapper', async ({ newPage }) => {

		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		{
			const paragraphs = Array.from( { length: 40 }, ( _, index ) => `Paragraph ${ index + 1 } contains ordinary text for a long scrolling document.` );
			await page.setContent( `<style>
				html, body, .body { position:fixed; overflow:hidden; height:100%; width:100%; margin:0 }
				.scroll { overflow:auto; height:100% }
				p { margin:0; padding:20px; font:16px/24px sans-serif }
			</style><div data-blocks-engine-capture-document-scope class="body"><div class="scroll">${ paragraphs.map( text => `<p>${ text }</p>` ).join( '' ) }</div></div>` );
			expect( await page.locator( 'p' ).last().evaluate( element => element.getBoundingClientRect().top ) ).toBeGreaterThan( 900 );
			const observation = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			expect( observation.textChars ).toBe( glyphs( paragraphs.join( ' ' ) ) );
		}
	}, 30_000 );

	it( 'counts text the user can scroll into view inside an outer clip, and no other clipped text', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		const row = '<b>Near</b><b>Far</b>';
		const root = ( inner: string, style = '' ) => `<div style="overflow:clip;width:300px;${ style }">${ inner }</div>`;
		const menu = ( style: string, items = row ) => `<nav style="display:flex;overflow-x:auto;${ style }">${ items }</nav>`;
		const list = ( style: string ) => `<div style="height:100px;overflow-y:auto;${ style }"><p>Near</p><p style="margin-top:400px">Far</p></div>`;
		const both = [ 'Near', 'Far' ], near = [ 'Near' ];
		for ( const [ name, html, painted ] of [
			[ 'sideways menu', root( menu( '' ) ), both ],
			[ 'same menu without the outer clip', menu( 'width:300px' ), both ],
			[ 'right-to-left menu', root( menu( 'direction:rtl' ) ), both ],
			[ 'row-reverse menu', root( menu( 'flex-direction:row-reverse' ) ), both ],
			[ 'vertical list', root( list( '' ), 'height:100px' ), both ],
			[ 'vertical-rl text', root( '<div style="writing-mode:vertical-rl;width:300px;height:100px;overflow-x:auto"><p>Near</p><p style="margin-right:400px">Far</p></div>' ), both ],
			[ 'menu inside a scrolling list', root( `<div style="height:100px;overflow-y:auto"><div style="height:400px"></div>${ menu( '' ) }</div>`, 'height:100px' ), both ],
			[ 'scrolling on the other axis only', root( `<div style="overflow-x:hidden;overflow-y:auto;height:100px"><div style="display:flex">${ row }</div></div>` ), near ],
			[ 'overflow-hidden carousel', root( menu( 'overflow-x:hidden' ) ), near ],
			[ 'text before the scroll origin', root( menu( 'position:relative', '<b>Near</b><b style="position:absolute;left:-250px">Far</b>' ) ), near ],
			[ 'text positioned outside the scroller', root( menu( '', '<b>Near</b><b style="position:absolute;left:350px">Far</b>' ), 'position:relative' ), near ],
			[ 'scroller outside the clip', root( `<b>Near</b>${ menu( 'width:200px;margin-left:320px', '<b>Far</b><b>Far</b>' ) }` ), near ],
			[ 'end of a scroller past the clip', root( menu( 'width:700px', '<b>Near</b><b style="margin-left:300px">Far</b>' ) ), near ],
			[ 'collapsed scroller', root( `<b>Near</b>${ menu( 'height:0', '<b>Far</b>' ) }` ), near ],
			[ 'closed drawer', root( `<b>Near</b><div style="height:0;overflow:hidden">${ menu( '', '<b>Far</b><b>Far</b>' ) }</div>` ), near ],
		] as const ) {
			await page.setContent( `<style>body{margin:0}p{margin:0}b{flex:none;width:320px;display:block}</style>${ html }` );
			const observation = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			expect.soft( observation.typography?.map( run => run.key ), name ).toEqual( painted );
			expect.soft( observation.textChars, name ).toBe( painted.join( '' ).replace( /\s/g, '' ).length );
		}
	}, 30_000 );

	it( 'counts partly painted text and focused links, including visible aria-hidden editorial labels', async ({ newPage }) => {

		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		{
			await page.setContent( `<style>body{margin:0;background:white;color:black}
				.partial{position:absolute;top:120px;left:20px;width:200px;height:24px;font:20px monospace;clip-path:inset(0 95% 0 0)}
				.focus{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
				.focus:focus{width:auto;height:auto;overflow:visible;clip-path:none}
			</style><a class="focus" href="#main">Focused link</a><main id="main"><p>Repeated label</p><p aria-hidden="true">Repeated label</p></main><span class="partial">MMMM partial text</span>` );
			const resting = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			expect( resting.textChars ).toBe( glyphs( 'Repeated label Repeated label MMMM partial text' ) );
			expect( resting.typography?.map( run => run.key ) ).toContain( 'MMMM partial text' );
			const png = PNG.sync.read( await page.locator( '.partial' ).screenshot() );
			expect( [ ...png.data ].some( ( value, index ) => index % 4 < 3 && value < 100 ) ).toBe( true );
			await page.locator( '.focus' ).focus();
			const focused = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			expect( focused.textChars ).toBe( glyphs( 'Focused link Repeated label Repeated label MMMM partial text' ) );
		}
	}, 30_000 );

	it( 'counts text drawn with CSS content like text in the page, but no glyph that stands for a picture', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		for ( const [ name, css, html, painted ] of [
			[ 'separator in the page', '', '<a href="/">Home</a><span> / </span><span>Lamp</span>', 'Home/Lamp' ],
			[ 'separator drawn with CSS', '.s::before{content:" / ";white-space:pre}', '<a href="/">Home</a><span class="s"></span><span>Lamp</span>', 'Home/Lamp' ],
			[ 'missing separator', '', '<a href="/">Home</a><span>Lamp</span>', 'HomeLamp' ],
			[ 'label from an attribute, with alternative text', '.s::after{content:attr(title) "!" / "Spoken"}', '<b class="s" title="New">Lamp</b>', 'LampNew!' ],
			[ 'unpainted text', '.s::before{content:"No";display:none}.t::before{content:"No";opacity:0}.u{opacity:0}.u::before{content:"No"}', '<b class="s">A</b><b class="t">B</b><b class="u"></b>', 'AB' ],
			[ 'icon glyphs, symbols and bullets', '.s::before{content:"\\f101"}.t::before{content:"e";font-family:icons}.u::before{content:"→"}.v::before{content:"•"}', '<b class="s">A</b><b class="t">B</b><b class="u">C</b><b class="v">D</b>', 'ABCD' ],
		] as const ) {
			await page.setContent( `<!doctype html><style>${ css }</style><p>${ html }</p>` );
			const observation = await observePage( page, page.url(), 1440, 0, null, undefined, undefined, true, true );
			expect.soft( observation.textChars + observation.drawnTextChars!, name ).toBe( painted.length );
		}
	}, 30_000 );

	it( 'excludes clipped capitalized labels that innerText reports in their rendered case', async ({ newPage }) => {

		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		{
			await page.setContent( `<style>.sub{position:absolute;height:0;overflow:hidden;text-transform:capitalize}</style>
				<nav><a href="#">Services</a><div class="sub"><a href="/a">Business continuity</a><a href="/b">*NEW* submit a ticket</a></div></nav><p>Visible prose.</p>` );
			const observation = await observePage( page, page.url(), 1440, 0, null, undefined, undefined, true, true );
			expect( observation.textChars ).toBe( glyphs( 'Services Visible prose.' ) );
		}
	}, 30_000 );

	it( 'counts only the selected label of a closed select on either side without forgiving missing prose', async ({ newPage }) => {

		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		{
			const prose = '<p>Essential visible page content.</p>';
			await page.setContent( `${ prose }<select><option>Other destination</option><option selected label="Current page">Internal value</option><option>Another destination</option></select>` );
			const source = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			await page.setContent( `${ prose }<button>Current page</button>` );
			const candidate = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			expect( source.textChars ).toBe( glyphs( 'Essential visible page content. Current page' ) );
			expect( scoreViewport( source, candidate ).failures.filter( failure => failure.startsWith( 'text ' ) ) ).toEqual( [] );
			expect( scoreViewport( candidate, source ).failures.filter( failure => failure.startsWith( 'text ' ) ) ).toEqual( [] );
			// A control laid unseen over its own visible label paints only the label.
			await page.setContent( `${ prose }<div style="position:relative">Sort<select style="position:absolute;inset:0;opacity:0"><option>Newest</option><option selected>Current page</option></select></div>` );
			const overlaid = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			expect( overlaid.textChars ).toBe( glyphs( 'Essential visible page content. Sort' ) );
			await page.setContent( '<button>Current page</button>' );
			const missing = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			expect( scoreViewport( source, missing ).failures ).toContain( `text ${ missing.textChars } chars !== source ${ source.textChars }` );
		}
	}, 30_000 );

	it( 'counts painted button input labels like button text', async ({ newPage }) => {
		const page = await newPage();
		for ( const [ html, chars ] of [
			[ '<input type="button" value="Send">', 4 ],
			[ '<button>Send</button>', 4 ],
			[ '<input type="button" value="Send" style="clip-path:inset(50%)">', 0 ],
			[ '<input type="submit">', 'Submit'.length ],
			[ '<input type="reset">', 'Reset'.length ],
			[ '<input type="submit" value="">', 0 ],
			[ '<input type="text" value="Send">', 0 ],
			[ '<p>Before</p><input type="submit" value="X"><p>After</p>', glyphs( 'Before X After' ) ],
			[ '<p>Before</p><button>X</button><p>After</p>', glyphs( 'Before X After' ) ],
			[ '<input type="button" value="Send"><span style="opacity:0">Send</span>Send', glyphs( 'Send Send' ) ],
		] as const ) {
			await page.setContent( html );
			const observation = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			expect( observation.textChars, html ).toBe( chars );
		}
	}, 30_000 );

	it( 'removes a clipped label in the case its text-transform renders', async ({ newPage }) => {

		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		{
			const css = '<style>header{text-transform:uppercase}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}</style>';
			// Without a later visible run of the word, a case-blind lookup keeps the label.
			await page.setContent( `${ css }<header><a href="/"><span class="sr">Brand</span>Home</a></header><p>Animals matter.</p>` );
			expect( ( await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true ) ).textChars ).toBe( glyphs( 'HOME Animals matter.' ) );
			// With one, it must not delete that visible run instead.
			await page.setContent( `${ css }<header><a href="/"><span class="sr">Brand</span>Home</a></header><p>Brand cares.</p>` );
			expect( ( await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true ) ).textChars ).toBe( glyphs( 'HOME Brand cares.' ) );
		}
	}, 30_000 );

	it( 'does not insert phantom separators when unpainted inline text is removed', async ({ newPage }) => {

		const page = await newPage();
		{
			await page.setContent( '<p>prefix<span style="font-size:0">Hidden label</span>suffix</p>' );
			const observation = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			expect( observation.textChars ).toBe( 'prefixsuffix'.length );
		}
	}, 30_000 );

	it( 'counts marquee text in its rest pose, whatever phase the loop is in', async ({ newPage }) => {

		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		{
			// A negative delay parks the infinite loop mid-cycle, where the first
			// item has scrolled out of the ribbon and the rest pose would show it.
			const ribbon = ( animation: string ) => `<style>@keyframes slide{to{transform:translateX(-100%)}}
				.ribbon{overflow:hidden;width:390px}.track{display:flex;width:max-content;animation:${ animation }}
				.track span{flex:none;width:300px}</style><div class="ribbon"><div class="track"><span>First item</span><span>Second item</span><span>Third item with a much longer label</span></div></div>`;
			await page.setContent( ribbon( 'none' ) );
			const rest = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			await page.setContent( ribbon( 'slide 100s linear -40s infinite' ) );
			const running = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			expect( running.textChars ).toBe( rest.textChars );
		}
	}, 30_000 );

	it( 'counts a finite exit animation\'s text in its rest pose, before and after the exit fills', async ({ newPage }) => {

		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		{
			// An intro overlay that hides itself with a forwards fill. Negative delays
			// park it mid-exit and after the fill, the two phases an observation can
			// land in depending on how long the page took to load and settle.
			const intro = ( animation: string ) => `<style>@keyframes release{to{opacity:0;visibility:hidden}}
				.intro{position:fixed;inset:0;animation:${ animation }}</style><div class="intro" aria-hidden="true"><div>Splash wordmark</div></div><main><p>Page content.</p></main>`;
			await page.setContent( intro( 'none' ) );
			const rest = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			expect( rest.textChars ).toBe( glyphs( 'Splash wordmark Page content.' ) );
			for ( const animation of [ 'release 10s ease -5s forwards', 'release 1s ease -2s forwards' ] ) {
				await page.setContent( intro( animation ) );
				const phase = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
				expect( phase.textChars, animation ).toBe( rest.textChars );
			}
		}
	}, 30_000 );

	it( 'keeps visible descendants through hidden ancestors and conservative nonrectangular clips', async ({ newPage }) => {

		const page = await newPage();
		{
			await page.setContent( '<div style="visibility:hidden">Unpainted ancestor<span style="visibility:visible">Visible child</span></div><p style="clip-path:polygon(0 0,100% 0,100% 100%,0 100%)">Ordinary polygon content</p>' );
			const observation = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			expect( observation.textChars ).toBe( glyphs( 'Visible child Ordinary polygon content' ) );
			expect( observation.typography?.map( run => run.key ) ).toContain( 'Visible child' );
		}
	}, 30_000 );

	it( 'does not count the separators innerText adds between boxes, whichever display makes them', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const labels = [ 'Real Estate', 'Tech', 'Founder', 'Careers', 'News' ];
		const css = '<style>body{margin:0;font:16px/24px Arial}nav a{display:inline-block;padding:0 10px}ul{display:flex;list-style:none;margin:0;padding:0}</style>';
		await page.setContent( `${ css }<nav>${ labels.map( label => `<a href="#">${ label }</a>` ).join( '' ) }</nav>` );
		const source = await observePage( page, page.url(), 1440, 0, null, undefined, undefined, true, true );
		await page.setContent( `${ css }<nav><ul>${ labels.map( label => `<li><a href="#">${ label }</a></li>` ).join( '' ) }</ul></nav>` );
		const copy = await observePage( page, page.url(), 1440, 0, null, undefined, undefined, true, true );
		expect( scoreViewport( source, copy ).failures ).toEqual( [] );
		expect( checkLayoutGeometry( source, copy ) ).toEqual( {} );
	}, 30_000 );

	// The character count cannot see two boxes collapse into one line; the place
	// of the text and the pixels can (#2545).
	it.for( [ [ 'small', '.contact small{font-size:13px}' ], [ 'span', '' ] ] as const )( 'still reports a label and an address that ran together, address in <%s>', { timeout: 30_000 }, async ( [ tag, css ], { newPage } ) => {
		const page = await newPage( { viewport: { width: 390, height: 300 } } );
		const contact = ( inner: string ) => `<style>body{margin:0;font:16px/24px Arial}.contact{display:grid;grid-template-columns:150px 1fr}${ css }</style>
			<p>Contact us</p><a class="contact" href="#">${ inner }</a>`;
		const parts = `<span>Email</span><${ tag }>hello@example.com</${ tag }>`;
		await page.setContent( contact( parts ) );
		const source = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
		const sourcePng = await page.screenshot( { fullPage: true } );
		await page.setContent( contact( `<span>${ parts }</span>` ) );
		const copy = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
		const copyPng = await page.screenshot( { fullPage: true } );
		expect( await attributedPixelRegionFailures( page, sourcePng, copyPng ) ).not.toEqual( [] );
		if ( tag === 'small' ) expect( checkLayoutGeometry( source, copy ).failures?.join() ).toContain( 'text position differs for 1 matched text run(s): "hello@example.com"' );
	} );

	it( 'excludes text whose glyphs are filled with nothing, and keeps glyphs painted another way', async ({ newPage }) => {
		const page = await newPage();
		for ( const [ style, painted ] of [
			[ 'color:transparent', false ],
			[ '-webkit-text-fill-color:transparent', false ],
			[ 'color:rgba(0,0,0,.01)', true ],
			[ 'color:transparent;-webkit-text-fill-color:red', true ],
			[ 'color:transparent;text-shadow:0 0 2px red', true ],
			[ 'color:transparent;-webkit-text-stroke:1px red', true ],
			[ 'color:transparent;text-decoration:underline red', true ],
			[ 'color:transparent;background:linear-gradient(red,blue);background-clip:text', true ],
		] as const ) {
			await page.setContent( `<p>Prose</p><button style="${ style }">Next</button>` );
			const observation = await observePage( page, page.url(), 1280, 0, null, undefined, undefined, true, true );
			expect( observation.textChars, style ).toBe( painted ? 'ProseNext'.length : 'Prose'.length );
		}
	}, 30_000 );
} );
