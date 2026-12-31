import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { capture } from './capture.js';

/** Where a visitor following the captured target lands: its scroll position once scrolled into view. */
const landing = ( node: Element ): number => {
	( node as HTMLElement ).scrollIntoView( { block: 'start', behavior: 'instant' } );
	return Math.round( window.scrollY );
};

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'Wix runtime anchor capture', () => {
	it.for( [
		{ delay: 0, position: 'fixed' },
		{ delay: 600, position: 'fixed' },
		{ delay: -1, position: 'fixed' },
		{ delay: 1000, position: 'static' },
	] )( 'observes scroll from a trusted click with delay $delay and $position trigger', { timeout: 20_000 }, async ( { delay, position }, { newPage } ) => {

		{
			const page = await newPage();
			await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( {
				contentType: 'text/html',
				body: `<style>body{margin:0}nav{position:${ position };top:0;z-index:5;height:20px}section{height:1000px}</style>
					<nav><a href="#runtime-section">Section</a></nav>
					<section>First</section><section id="section-source">Destination</section><section>Last</section>
					<script>document.querySelector('a').addEventListener('click', event => {
						event.preventDefault();
						if (!event.isTrusted) return;
						document.querySelector('a').dataset.clicks = String(Number(document.querySelector('a').dataset.clicks || 0) + 1);
						if (${ delay } < 0) return;
						const move = () => window.scrollTo({top:document.getElementById('section-source').offsetTop,behavior:'instant'});
						if (${ delay } === 0) move(); else setTimeout(move, ${ delay });
					});</script>`,
			} ) );
			await page.goto( 'https://anchor.test/' );
			await capture.prepare!( page, { url: page.url(), viewport: 'desktop' } );
			if ( delay < 0 ) {
				expect( await page.locator( '#runtime-section' ).count() ).toBe( 0 );
				expect( await page.locator( 'a' ).getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toContain( 'did not move' );
			} else {
				expect( await page.locator( 'a' ).getAttribute( 'data-clicks' ) ).toBe( '1' );
				expect( await page.locator( '#runtime-section' ).count() ).toBe( 1 );
				expect( await page.locator( '#runtime-section' ).evaluate( landing ) ).toBe( position === 'static' ? 1020 : 1000 );
				// The target lives inside the section the runtime scrolled to.
				expect( await page.locator( '#section-source > #runtime-section' ).count() ).toBe( 1 );
				expect( await page.locator( 'a' ).getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toBeNull();
			}
		}
	} );

	it( 'resolves a short final section when the runtime scroll clamps at the document bottom', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 1024, height: 800 } } );
			await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( {
				contentType: 'text/html',
				body: `<style>body{margin:0}nav{position:fixed;top:0;z-index:5}section{height:1000px}#final-source{height:200px}</style>
					<nav><a href="#final-runtime">Contact</a></nav>
					<section>Introduction</section><section id="final-source">Contact details</section>
					<script>document.querySelector('a').addEventListener('click', event => {
						event.preventDefault();
						if (event.isTrusted) window.scrollTo({top:document.getElementById('final-source').offsetTop,behavior:'instant'});
					});</script>`,
			} ) );
			await page.goto( 'https://anchor.test/' );
			await capture.prepare!( page, { url: page.url(), viewport: 'desktop' } );
			expect( await page.locator( '#final-source > #final-runtime[data-blocks-engine-capture-anchor-target="final-runtime"]' ).count() ).toBe( 1 );
			expect( await page.locator( 'a' ).getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toBeNull();
			expect( await page.locator( '#final-runtime' ).evaluate( landing ) ).toBe( 400 );
		}
	}, 20_000 );

	it.for( [ false, true ] )( 'resolves a fixed header fragment already at its top landing without changing a mid-page fragment (hide on scroll-down: %s)', { timeout: 20_000 }, async ( hideOnScrollDown, { newPage } ) => {

		{
			const page = await newPage();
			await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( {
				contentType: 'text/html',
				body: `<style>body{margin:0}header{position:fixed;top:0;z-index:5}section{height:1000px}</style>
					<header><a href="#welcome">Welcome</a> <a href="#about">About</a></header>
					<section id="welcome-source">Welcome</section><section id="about-source">About</section><section>End</section>
					<script>document.querySelectorAll('header a').forEach((link, index) => link.addEventListener('click', event => {
						event.preventDefault();
						if (event.isTrusted) window.scrollTo({top:index * 1000,behavior:'instant'});
					}));
					if (${ hideOnScrollDown }) {
						let previousY = scrollY;
						addEventListener('scroll', () => {
							document.querySelector('header').style.transform = scrollY > previousY ? 'translateY(-100%)' : '';
							previousY = scrollY;
						});
					}</script>`,
			} ) );
			await page.goto( 'https://anchor.test/' );
			await capture.prepare!( page, { url: page.url(), viewport: 'desktop' } );
			for ( const [ fragment, top ] of [ [ 'welcome', 0 ], [ 'about', 1000 ] ] as const ) {
				expect( await page.locator( `#${ fragment }-source > #${ fragment }[data-blocks-engine-capture-anchor-target="${ fragment }"]` ).count() ).toBe( 1 );
				expect( await page.locator( `#${ fragment }` ).evaluate( landing ) ).toBe( top );
				expect( await page.locator( `a[href="#${ fragment }"],a[href="/#${ fragment }"]` ).getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toBeNull();
			}
		}
	} );

	it.for( [ 'fixed', 'sticky' ] )( 'does not take a section inside the %s header for the landing', async ( position, { newPage } ) => {
		const page = await newPage();
		await page.route( 'https://anchor.test/**', ( route ) =>
			route.fulfill( {
				contentType: 'text/html',
				body: `<style>body{margin:0}header{position:${ position };top:0;z-index:5;height:60px}main section{height:1000px}</style>
					<header><section id="header-strip"><a data-anchor="services" href="https://anchor.test/page">Services</a></section></header>
					<main><section id="top">Top</section><section id="services-source">Services</section><section>End</section></main>`,
			} )
		);
		await page.goto( 'https://anchor.test/page' );
		await page.evaluate( () => {
			document.querySelector( '[data-anchor]' )!.addEventListener( 'click', ( event ) => {
				event.preventDefault();
				window.scrollTo( 0, document.getElementById( 'services-source' )!.getBoundingClientRect().top + scrollY - 60 );
			} );
		} );

		await capture.prepare!( page, { url: page.url(), viewport: 'desktop' } );

		expect( await page.locator( '#services' ).evaluate( ( marker ) => marker.parentElement?.id ) ).toBe( 'services-source' );
	} );

	it( 'keeps the runtime landing offset and follows its section when content above it changes height', async ({ newPage }) => {

		{
			const page = await newPage();
			await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( {
				contentType: 'text/html',
				body: `<style>body{margin:0}header{position:fixed;top:0;z-index:5;height:60px}section{height:1000px}</style>
					<header><a href="#team">Team</a></header>
					<div id="banner" style="height:34px"></div><section>First</section><section id="team-source">Team</section><section>Last</section>
					<script>document.querySelector('a').addEventListener('click', event => {
						event.preventDefault();
						// The runtime keeps the section 16px clear of the viewport edge.
						if (event.isTrusted) window.scrollTo({ top: document.getElementById('team-source').offsetTop - 16, behavior: 'instant' });
					});</script>`,
			} ) );
			await page.goto( 'https://anchor.test/' );
			await capture.prepare!( page, { url: page.url(), viewport: 'desktop' } );
			expect( await page.locator( '#team' ).evaluate( landing ) ).toBe( 1034 - 16 );
			// The platform banner is removed and media above the section grows.
			await page.evaluate( () => {
				document.getElementById( 'banner' )!.remove();
				( document.querySelector( 'section' ) as HTMLElement ).style.height = '1300px';
			} );
			expect( await page.locator( '#team' ).evaluate( landing ) ).toBe( 1300 - 16 );
		}
	}, 20_000 );

	it( 'resolves every section link when the header hides after the first runtime scroll', async ({ newPage }) => {

		{
			const page = await newPage();
			// A header that slides away once the page has scrolled, as many site
			// headers do: each link is only clickable from the top of the page.
			await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( {
				contentType: 'text/html',
				body: `<style>body{margin:0}header{position:fixed;top:0;z-index:5;background:#fff}
					header.away{transform:translateY(-100%)}section{height:1000px}</style>
					<header><a href="#first-runtime">First</a> <a href="#second-runtime">Second</a> <a href="#third-runtime">Third</a></header>
					<section>Top</section><section>One</section><section>Two</section><section>Three</section><section>End</section>
					<script>
						addEventListener('scroll', () => document.querySelector('header').classList.toggle('away', scrollY > 0));
						document.querySelectorAll('header a').forEach((link, index) => link.addEventListener('click', event => {
							event.preventDefault();
							if (event.isTrusted) window.scrollTo({ top: 1000 * (index + 1), behavior: 'instant' });
						}));
					</script>`,
			} ) );
			await page.goto( 'https://anchor.test/' );
			await capture.prepare!( page, { url: page.url(), viewport: 'desktop' } );
			for ( const [ fragment, top ] of [ [ 'first-runtime', 1000 ], [ 'second-runtime', 2000 ], [ 'third-runtime', 3000 ] ] as const ) {
				expect( await page.locator( `#${ fragment }` ).count(), fragment ).toBe( 1 );
				expect( await page.locator( `#${ fragment }` ).evaluate( landing ), fragment ).toBe( top );
			}
		}
	}, 60_000 );

	// A click whose landing never starts used to hold the full scroll bound
	// per fragment (#839): every drawer link on a wide mobile document paid
	// 3s of nothing. Once the document holds its scroll and height past the
	// no-move beat, the landing is not coming and the wait ends.
	it( 'gives up on a scroll that never starts without paying the whole bound per fragment', async ({ newPage }) => {

		{
			const page = await newPage();
			await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( {
				contentType: 'text/html',
				body: `<style>body{margin:0}header{position:fixed;top:0;z-index:5}section{height:800px}</style>
					<header><a href="#dead-one">One</a> <a href="#dead-two">Two</a></header>
					<section>Top</section><section>One</section><section>Two</section>
					<script>document.querySelectorAll('header a').forEach((link) => link.addEventListener('click', (event) => event.preventDefault()));</script>`,
			} ) );
			await page.goto( 'https://anchor.test/' );
			await capture.prepare!( page, { url: page.url(), viewport: 'mobile' } );
			expect( await page.locator( 'a[href$="#dead-one"]' ).getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toContain( 'did not move' );
			expect( await page.locator( 'a[href$="#dead-two"]' ).getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toContain( 'did not move' );
			// Timer bounds are checked with virtual time in anchor-scroll.test.ts;
			// browser scheduling and the preparation sweep are not part of that bound.
		}
	}, 30_000 );

	// A drawer keeps the body's scroll locked while it is open: waiting for the
	// landing with the drawer still up pays the full scroll bound on every
	// fragment and ships unresolved anchors that resolve in milliseconds once
	// the drawer is gone first.
	it( 'closes an opened menu before waiting for the runtime scroll behind its link', async ({ newPage }) => {

		{
			const page = await newPage();
			await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( {
				contentType: 'text/html',
				body: `<style>body{margin:0}button{position:fixed;top:0;z-index:9}section{height:1000px}
					#drawer{position:fixed;inset:0;z-index:5;background:#fff;display:none}</style>
					<button aria-label="menu" onclick="openDrawer()">Menu</button>
					<div id="drawer" role="dialog" data-hook="menu-root"><a href="https://anchor.test/#team" style="display:block;margin-top:220px">Team</a></div>
					<section>Top</section><section id="team-source">Team</section><section>End</section>
					<script>
						function lock( locked ) { document.documentElement.style.overflow = locked ? 'hidden' : ''; }
						function openDrawer() { document.getElementById('drawer').style.display = 'block'; lock( true ); }
						function closeDrawer() { document.getElementById('drawer').style.display = 'none'; lock( false ); }
						// The drawer's runtime does not follow the link itself: closing
						// the drawer is what releases the navigation it queued.
						addEventListener('keydown', ( event ) => {
							if ( event.key !== 'Escape' ) return;
							closeDrawer();
							setTimeout( () => window.scrollTo( { top: 1000, behavior: 'instant' } ), 50 );
						});
						document.querySelector('#drawer a').addEventListener('click', ( event ) => event.preventDefault());
					</script>`,
			} ) );
			await page.goto( 'https://anchor.test/' );
			await capture.prepare!( page, { url: page.url(), viewport: 'mobile' } );
			// The navigation the visitor asked for happened once the drawer was
			// gone: a real target stands behind the fragment.
						expect( await page.locator( '#team' ).count() ).toBe( 1 );
			expect( await page.locator( '#team-source > #team' ).count() ).toBe( 1 );
			expect( await page.locator( '#team' ).evaluate( landing ) ).toBe( 1000 );
			expect( await page.locator( 'a[href$="#team"]' ).getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toBeNull();
			// The capture records the closed page.
			expect( await page.locator( '#drawer' ).evaluate( ( drawer ) => getComputedStyle( drawer as HTMLElement ).display ) ).toBe( 'none' );
		}
	}, 60_000 );

	it.for( [ 'popup', 'controls', 'label', 'none', 'unrelated', 'rerender', 'expanded' ] )( 'resolves collapsed phone navigation with a %s opener', { timeout: 30_000 }, async ( kind, { newPage } ) => {

		{
			const page = await newPage( { viewport: { width: 390, height: 768 } } );
			const button = kind === 'none' ? '' : `<button ${ kind === 'label' ? 'aria-label="Menu"' : `aria-expanded="false" ${ kind === 'controls' ? 'aria-controls="site-nav"' : 'aria-haspopup="true"' }` }>Open</button>`;
			await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( {
				contentType: 'text/html',
				body: `<style>body{margin:0}nav,button{position:fixed;top:0;z-index:5}#links{display:none;margin-top:40px}section{height:1000px}</style>
					${ kind === 'controls' || kind === 'unrelated' ? button : '' }
					<nav id="site-nav" aria-label="Site">${ kind === 'controls' || kind === 'unrelated' ? '' : button }
					<div id="links" ${ kind === 'expanded' ? 'style="display:block"' : '' }><a href="https://anchor.test/" data-anchor="team">Team</a><a href="https://anchor.test/" data-anchor="contact">Contact</a></div></nav>
					<section>Top</section><section id="team-source">Team</section><section id="contact-source">Contact</section><section>End</section>
					<script>
						const persistent = ${ kind === 'rerender' || kind === 'expanded' };
						if (${ kind === 'expanded' }) document.querySelector('button').setAttribute('aria-expanded', 'true');
						document.querySelector('button')?.addEventListener('click', () => {
							const opening = document.querySelector('button').getAttribute('aria-expanded') !== 'true';
							const links = document.getElementById('links');
							if (persistent && opening) links.innerHTML = '<a href="https://anchor.test/" data-anchor="team">Team</a><a href="https://anchor.test/" data-anchor="contact">Contact</a>';
							links.style.display = opening ? 'block' : 'none';
							document.querySelector('button').setAttribute('aria-expanded', String(opening));
						});
						document.querySelector('nav').addEventListener('click', event => {
							const link = event.target.closest('a');
							if (!link) return;
							event.preventDefault();
							if (!event.isTrusted) return;
							if (!persistent) {
								document.getElementById('links').style.display = 'none';
								document.querySelector('button')?.setAttribute('aria-expanded', 'false');
							}
							window.scrollTo({top:link.dataset.anchor === 'team' ? 1000 : 2000,behavior:'instant'});
						});
					</script>`,
			} ) );
			await page.goto( 'https://anchor.test/' );
			await capture.prepare!( page, { url: page.url(), viewport: 'mobile' } );
			for ( const fragment of [ 'team', 'contact' ] ) {
				const link = page.locator( `a[data-anchor="${ fragment }"]` );
				if ( kind === 'none' || kind === 'unrelated' ) {
					expect( await link.getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toBe( 'no rendered fragment trigger' );
					expect( await page.locator( `#${ fragment }` ).count() ).toBe( 0 );
				} else {
					expect( await link.getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toBeNull();
					expect( await link.getAttribute( 'href' ) ).toBe( `/#${ fragment }` );
					expect( await page.locator( `#${ fragment }-source > #${ fragment }[data-blocks-engine-capture-anchor-target="${ fragment }"]` ).count() ).toBe( 1 );
				}
			}
			if ( kind !== 'none' && kind !== 'unrelated' ) {
				expect( await page.locator( 'button' ).getAttribute( 'aria-expanded' ) ).toBe( 'false' );
			}
		}
	} );

	// Wix's phone header: a `div[role="button"]` toggle with no disclosure
	// state opens a dialog holding the site nav, while a video widget in the
	// page content labels its own options button "menu".
	it( 'opens a role="button" navigation toggle rather than an unrelated "menu" control', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 390, height: 768 } } );
			const video = '<div class="video"><button class="video-menu" aria-label="menu" onclick="this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1)">⋯</button></div>';
			await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( {
				contentType: 'text/html',
				body: `<style>body{margin:0}header{position:fixed;top:0;z-index:5;height:40px}#drawer{display:none;position:fixed;inset:40px 0 0;background:#fff}section{height:1000px}</style>
					<main>${ video }<section>Top</section><section id="team-source">Team</section><section id="contact-source">Contact</section><section>End</section></main>
					<header><div id="toggle" role="button" tabindex="0" aria-label="Open navigation menu">☰</div>
					<div id="drawer" role="dialog" aria-modal="true"><div id="overlay"></div><nav aria-label="Site"><a href="https://anchor.test/" data-anchor="team">Team</a><a href="https://anchor.test/" data-anchor="contact">Contact</a><a href="https://anchor.test/blog">Blog</a></nav></div></header>
					<script>
						const drawer = document.getElementById('drawer');
						const toggle = document.getElementById('toggle');
						// Like Wix's animation, opening leaves inline styles on the drawer's layers.
						const show = open => { if (open) Object.assign(document.getElementById('overlay').style, { opacity: '1', visibility: 'inherit' }); drawer.style.display = open ? 'block' : 'none'; toggle.setAttribute('aria-label', open ? 'Close navigation menu' : 'Open navigation menu'); };
						toggle.addEventListener('click', () => show(drawer.style.display !== 'block'));
						addEventListener('keydown', event => { if (event.key === 'Escape') show(false); });
						drawer.addEventListener('click', event => {
							const link = event.target.closest('a');
							if (!link || !link.dataset.anchor) return;
							event.preventDefault();
							if (!event.isTrusted) return;
							show(false);
							window.scrollTo({top:link.dataset.anchor === 'team' ? 1000 : 2000,behavior:'instant'});
						});
					</script>`,
			} ) );
			await page.goto( 'https://anchor.test/' );
			await capture.prepare!( page, { url: page.url(), viewport: 'mobile' } );
			for ( const fragment of [ 'team', 'contact' ] ) {
				const link = page.locator( `a[data-anchor="${ fragment }"]` );
				expect( await link.getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toBeNull();
				// The same href a route without these sections records for the link.
				expect( await link.getAttribute( 'href' ) ).toBe( `/#${ fragment }` );
				expect( await page.locator( `#${ fragment }-source > #${ fragment }[data-blocks-engine-capture-anchor-target="${ fragment }"]` ).count() ).toBe( 1 );
			}
			expect( await page.locator( '.video-menu' ).getAttribute( 'data-clicks' ) ).toBeNull();
			expect( await page.locator( '#drawer' ).evaluate( ( drawer ) => getComputedStyle( drawer ).display ) ).toBe( 'none' );
			// The drawer is recorded as it rests, as on a route that never opened it.
			expect( await page.locator( '#drawer' ).getAttribute( 'style' ) ).toBeNull();
			expect( await page.locator( '#overlay' ).getAttribute( 'style' ) ).toBeNull();
		}
	}, 30_000 );

	it( 'closes an opened menu when it contains no rendered fragment trigger', async ({ newPage }) => {

		{
			const page = await newPage();
			await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( {
				contentType: 'text/html',
				body: `<style>nav{display:none}#drawer{display:none;position:fixed;inset:0;background:#fff}</style>
					<nav><a href="#pricing">Pricing</a><a href="#faq">FAQ</a></nav>
					<button aria-label="Menu" onclick="document.getElementById('drawer').style.display = 'block'">Menu</button>
					<div id="drawer" role="dialog"><a href="https://anchor.test/about">About</a></div>
					<script>addEventListener('keydown', ( event ) => {
						if (event.key === 'Escape') document.getElementById('drawer').style.display = 'none';
					});</script>`,
			} ) );
			await page.goto( 'https://anchor.test/' );
			await capture.prepare!( page, { url: page.url(), viewport: 'mobile' } );
			for ( const fragment of [ 'pricing', 'faq' ] ) {
				expect( await page.locator( `nav a[href="#${ fragment }"]` ).getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toBe( 'no rendered fragment trigger' );
			}
			expect( await page.locator( '#drawer' ).evaluate( ( drawer ) => getComputedStyle( drawer ).display ) ).toBe( 'none' );
		}
	}, 30_000 );

	it( 'marks a link whose trigger cannot be clicked instead of abandoning the remaining links', async ({ newPage }) => {

		{
			const page = await newPage();
			await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( {
				contentType: 'text/html',
				body: `<style>body{margin:0}header{position:fixed;top:0;z-index:5;background:#fff}section{height:1000px}
					#shield{position:fixed;top:0;left:0;width:60px;height:40px;z-index:9}</style>
					<header><a href="#blocked-runtime">Blocked</a> <a href="#open-runtime" style="margin-left:80px">Open</a></header>
					<div id="shield"></div>
					<section>Top</section><section>Blocked</section><section>Open</section><section>End</section>
					<script>document.querySelectorAll('header a').forEach((link, index) => link.addEventListener('click', event => {
						event.preventDefault();
						if (event.isTrusted) window.scrollTo({ top: 1000 * (index + 1), behavior: 'instant' });
					}));</script>`,
			} ) );
			await page.goto( 'https://anchor.test/' );
			await capture.prepare!( page, { url: page.url(), viewport: 'desktop' } );
			expect( await page.locator( 'a[href$="#blocked-runtime"]' ).getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toContain( 'click' );
			expect( await page.locator( '#open-runtime' ).count() ).toBe( 1 );
			expect( await page.locator( '#open-runtime' ).evaluate( landing ) ).toBe( 2000 );
		}
	}, 60_000 );

	it( 'keeps a cross-page data-anchor intent in the href instead of dropping it', async ({ newPage }) => {

		{
			const page = await newPage();
			await page.route( 'https://anchor.test/**', ( route ) => {
				const url = new URL( route.request().url() );
				if ( url.pathname !== '/project' )
					return route.fulfill( { contentType: 'text/html', body: '<main>Home</main>' } );
				return route.fulfill( {
					contentType: 'text/html',
					body: '<nav><a href="https://anchor.test/" data-anchor="dataItem-home-section">Expertise</a></nav>',
				} );
			} );
			await page.goto( 'https://anchor.test/project' );
			await capture.prepare!( page, { url: page.url(), viewport: 'desktop' } );

			const link = page.locator( 'nav a' );
			expect( await link.getAttribute( 'data-blocks-engine-capture-anchor-fragment' ) ).toBe(
				'dataItem-home-section'
			);
			// The href now names the target page and its section, so a reader
			// landing there from a project page reaches the section, not the top.
			const resolved = new URL(
				( await link.evaluate( ( el ) => ( el as HTMLAnchorElement ).href ) )!
			);
			expect( `${ resolved.pathname }${ resolved.hash }` ).toBe(
				'/#dataItem-home-section'
			);
			// The target lives on the other route: nothing is resolved locally,
			// and observing it must not navigate away from the captured page.
			expect( await page.locator( '[data-blocks-engine-capture-anchor-target]' ).count() ).toBe( 0 );
			expect( await link.getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toBeNull();
			expect( page.url() ).toBe( 'https://anchor.test/project' );
		}
	}, 20_000 );

	it( 'marks the menu again when the runtime rerenders it after prepare', async ({ newPage }) => {
		const page = await newPage();
		const menu = '<ul><li><a href="https://anchor.test/" data-anchor="dataItem-home-section">Expertise</a></li>' +
			'<li id="menu__more__"><div data-testid="linkElement" tabindex="0" aria-haspopup="true">More</div></li></ul>' +
			'<div id="menu-hiddenA11ySubMenuIndication" style="display:none">Use tab to navigate through the menu items.</div>';
		await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( { contentType: 'text/html', body: `<nav>${ menu }</nav><main>Project</main>` } ) );
		await page.goto( 'https://anchor.test/project' );
		await capture.prepare!( page, { url: page.url(), viewport: 'desktop' } );
		// A scroll-driven rerender restores the server's menu markup.
		await page.evaluate( ( markup ) => { document.querySelector( 'nav' )!.innerHTML = markup; }, menu );
		await capture.beforeSerialize!( page, { url: page.url(), viewport: 'desktop' } );
		expect( await page.locator( 'nav a' ).getAttribute( 'href' ) ).toBe( '/#dataItem-home-section' );
		expect( await page.locator( '#menu__more__ [data-testid="linkElement"]' ).getAttribute( 'role' ) ).toBe( 'button' );
		expect( await page.locator( '#menu-hiddenA11ySubMenuIndication' ).count() ).toBe( 0 );
	}, 20_000 );

	// Wix's phone header (#822): the desktop navbar keeps its links in the DOM
	// at zero size, while the hamburger (`aria-haspopup="dialog"`, no
	// `aria-controls`) opens a dialog holding its own copy of the menu.
	it( 'follows a link from the dialog the menu opener pops up when the hidden navbar stays collapsed', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 390, height: 768 } } );
		await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( {
			contentType: 'text/html',
			body: `<style>body{margin:0}header{position:fixed;top:0;z-index:5;height:40px}#navbar{display:none}#drawer{display:none;position:fixed;inset:40px 0 0;background:#fff}section{height:1000px}</style>
				<header><nav id="navbar" aria-label="Site"><a href="https://anchor.test/#team">Team</a><a href="https://anchor.test/#contact">Contact</a></nav>
				<button aria-haspopup="dialog" aria-label="Menu">☰</button></header>
				<div id="drawer" role="dialog" aria-modal="true"></div>
				<section>Top</section><section id="team-source">Team</section><section id="contact-source">Contact</section><section>End</section>
				<script>
					const drawer = document.getElementById('drawer');
					// The dialog renders its menu when it opens.
					document.querySelector('button').addEventListener('click', () => {
						drawer.innerHTML = '<nav aria-label="Site"><a href="https://anchor.test/#team">Team</a><a href="https://anchor.test/#contact">Contact</a></nav>';
						drawer.style.display = 'block';
					});
					drawer.addEventListener('click', event => {
						const link = event.target.closest('a');
						if (!link) return;
						event.preventDefault();
						if (!event.isTrusted) return;
						drawer.style.display = 'none';
						window.scrollTo({top:link.hash === '#team' ? 1000 : 2000,behavior:'instant'});
					});
				</script>`,
		} ) );
		await page.goto( 'https://anchor.test/' );
		await capture.prepare!( page, { url: page.url(), viewport: 'mobile' } );
		for ( const fragment of [ 'team', 'contact' ] ) {
			expect( await page.locator( `#navbar a[href$="#${ fragment }"]` ).getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toBeNull();
			expect( await page.locator( `#${ fragment }-source > #${ fragment }[data-blocks-engine-capture-anchor-target="${ fragment }"]` ).count() ).toBe( 1 );
		}
		expect( await page.locator( '#drawer' ).evaluate( ( drawer ) => getComputedStyle( drawer ).display ) ).toBe( 'none' );
	}, 30_000 );

	// Reference observation prepares the same document once per width (#822).
	// Where each fragment lands is a property of the document: a load that can
	// confirm the observed section reuses it rather than paying a runtime click
	// and landing wait per fragment again.
	it( 'reuses fragment targets an earlier load of the document observed, and observes the ones it cannot confirm', async ({ newPage }) => {
		const load = async ( teamId: string ) => {
			const page = await newPage();
			await page.route( 'https://anchor.test/**', ( route ) => route.fulfill( { contentType: 'text/html', body: `<style>body{margin:0}nav{position:fixed;top:0;z-index:5;height:20px}section{height:1000px}</style>
				<nav><a href="#team">Team</a> <a href="#contact">Contact</a></nav>
				<section>Top</section><section id="${ teamId }" data-section="team">Team</section><section id="contact-source" data-section="contact">Contact</section><section>End</section>
				<script>document.querySelectorAll('nav a').forEach(link => link.addEventListener('click', event => {
					event.preventDefault();
					if (!event.isTrusted) return;
					link.dataset.clicks = String(Number(link.dataset.clicks || 0) + 1);
					// A runtime that takes a beat to move, as Wix's anchor scroll does.
					const target = document.querySelector('[data-section="' + link.hash.slice(1) + '"]');
					setTimeout(() => window.scrollTo({top:target.offsetTop,behavior:'instant'}), 300);
				}));</script>` } ) );
			await page.goto( 'https://anchor.test/' );
			return page;
		};
		const prepared = await load( 'team-source' );
		await capture.prepare!( prepared, { url: prepared.url(), viewport: 'desktop' } );
		const preparation = await capture.readPreparation!( prepared );
		expect( preparation ).toEqual( { anchorTargets: [
			{ fragment: 'team', sourceId: 'team-source', margin: 0 },
			{ fragment: 'contact', sourceId: 'contact-source', margin: 0 },
		] } );

		const page = await load( 'team-source' );
		await capture.prepare!( page, { url: page.url(), viewport: 'desktop', preparation } );
		for ( const fragment of [ 'team', 'contact' ] ) {
			const link = page.locator( `nav a:has-text("${ fragment === 'team' ? 'Team' : 'Contact' }")` );
			expect( await link.getAttribute( 'data-clicks' ) ).toBeNull();
			expect( await link.getAttribute( 'href' ) ).toBe( `/#${ fragment }` );
			expect( await page.locator( `[data-section="${ fragment }"] > #${ fragment }[data-blocks-engine-capture-anchor-target="${ fragment }"]` ).count() ).toBe( 1 );
		}

		// This load renders the team section under another identity: only the
		// contact target is confirmed, and team is observed through its runtime.
		const renamed = await load( 'team-renamed' );
		await capture.prepare!( renamed, { url: renamed.url(), viewport: 'desktop', preparation } );
		expect( await renamed.locator( 'nav a:has-text("Contact")' ).getAttribute( 'data-clicks' ) ).toBeNull();
		expect( await renamed.locator( 'nav a:has-text("Team")' ).getAttribute( 'data-clicks' ) ).toBe( '1' );
		for ( const fragment of [ 'team', 'contact' ] ) {
			expect( await renamed.locator( `[data-section="${ fragment }"] > #${ fragment }[data-blocks-engine-capture-anchor-target="${ fragment }"]` ).count() ).toBe( 1 );
		}
	}, 30_000 );
} );
