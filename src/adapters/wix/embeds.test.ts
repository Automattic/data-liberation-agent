import { existsSync } from 'node:fs';
import { chromium, type Page } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { capture } from './capture.js';
import { applySourceCleanup, cleanupPolicy, readSourceCleanup } from '../../lib/source-cleanup.js';
import { portWixRuntimeEmbeds } from './embeds.js';
import { wixAdapter } from './index.js';
import {
	googleMapsEmbedUrl,
	googleMapsViewFromLink,
	googleMapsViewFromSearchLink,
	portWixEventMaps,
	wixEventVenueView,
	isWixGoogleMapFrame,
	wixAppInstance,
	wixAppMapView,
	wixEmbedNote,
} from './embeds.js';

const MAP_WRAPPER =
	'https://static.parastorage.com/services/editor-elements-library/dist/thunderbolt/media/googleMap.f3347ff6.html?defaultLocation=0&showZoom=true&language=en&region=US&id=dataItem-l6jp98mb&origin=https%3A%2F%2Fwww.example-hoa.test';

const base64Url = ( value: unknown ) =>
	Buffer.from( JSON.stringify( value ) ).toString( 'base64' ).replace( /\+/g, '-' ).replace( /\//g, '_' ).replace( /=+$/, '' );
const INSTANCE = `7UqG_EpycyF9calKVehmsqGeIuka3seGpv-QJJliLrY.${ base64Url( {
	instanceId: '782da0af-ba00-440a-a6bf-7e12144559d0',
	appDefId: '13ee10a3-ecb9-7eff-4298-d2f9f34acf0d',
	siteOwnerId: 'cf2dfb92-9277-42cc-8440-d28b68b81db4',
} ) }`;
const APP_WIDGET = `https://dev-wix-languages.appspot.com/widget?pageId=vt13i&compId=comp-l76p8of1&viewerCompId=comp-l76p8of1&width=180&height=180&instance=${ INSTANCE }&commonConfig=%7B%22host%22%3A%22VIEWER%22%7D`;
const APP_MAP = `https://events.wixapps.net/events-server/html/google-map-v2?locale=de&lat=51.3396955&lng=12.3730747&instance=${ INSTANCE }`;
const HTML_EMBED = 'https://www-example-hoa-test.filesusr.com/html/cf2dfb_0123456789abcdef0123456789abcdef.html';

it( 'recognizes site-authored documents only at the parsed Wix file host and HTML path', () => {
	const page = new URL( 'https://studio.example/' );
	const matches = wixAdapter.liberation!.isEmbeddedDocument!;
	expect( matches( new URL( 'https://synthetic.filesusr.com/html/viewer' ), page ) ).toBe( true );
	for ( const src of [
		'https://synthetic.filesusr.com/media/viewer',
		'https://synthetic.filesusr.com.example/html/viewer',
		'https://filesusr.com/html/viewer',
		'https://video.example/embed?src=https://synthetic.filesusr.com/html/viewer',
	] ) expect( matches( new URL( src ), page ) ).toBe( false );
} );

describe( 'isWixGoogleMapFrame', () => {
	it( 'recognises the Wix map wrapper page', () => {
		expect( isWixGoogleMapFrame( MAP_WRAPPER ) ).toBe( true );
	} );

	it( 'ignores real Google Maps embeds and other parastorage files', () => {
		expect( isWixGoogleMapFrame( 'https://www.google.com/maps/embed?pb=!1m18' ) ).toBe( false );
		expect( isWixGoogleMapFrame( 'https://static.parastorage.com/services/editor-elements-library/dist/thunderbolt/media/video.html' ) ).toBe( false );
		expect( isWixGoogleMapFrame( 'not a url' ) ).toBe( false );
	} );
} );

describe( 'wixAppInstance', () => {
	it( 'recognises an App Market widget by its signed instance token', () => {
		expect( wixAppInstance( APP_WIDGET ) ).toEqual( { appDefId: '13ee10a3-ecb9-7eff-4298-d2f9f34acf0d' } );
	} );

	it( 'leaves Wix HTML embeds and ordinary third-party iframes alone', () => {
		expect( wixAppInstance( HTML_EMBED ) ).toBeNull();
		expect( wixAppInstance( 'https://www.youtube.com/embed/abc123' ) ).toBeNull();
		// An `instance` parameter that is not a signed Wix payload is not an app widget.
		expect( wixAppInstance( 'https://widgets.example.test/w?instance=42' ) ).toBeNull();
		expect( wixAppInstance( `https://widgets.example.test/w?instance=abc.${ base64Url( { other: 1 } ) }` ) ).toBeNull();
	} );
} );

describe( 'wixAppMapView', () => {
	it( 'reads the location an App Market map widget names in its URL', () => {
		expect( wixAppMapView( APP_MAP ) ).toEqual( { lat: 51.3396955, lng: 12.3730747 } );
	} );

	it( 'ignores app widgets that are not maps or name no location', () => {
		expect( wixAppMapView( APP_WIDGET ) ).toBeNull();
		expect( wixAppMapView( APP_MAP.replace( 'lat=51.3396955&', '' ) ) ).toBeNull();
		expect( wixAppMapView( APP_MAP.replace( '51.3396955', 'north' ) ) ).toBeNull();
		// Without a signed instance it is not a Wix app widget.
		expect( wixAppMapView( 'https://maps.example.test/map?lat=51.3&lng=12.3' ) ).toBeNull();
	} );
} );

describe( 'Google Maps embed URL', () => {
	it( 'reads the centre and zoom from Google’s own view link', () => {
		expect(
			googleMapsViewFromLink( 'https://maps.google.com/maps?ll=42.508993,-83.400679&z=17&t=m&hl=en&gl=US&mapclient=apiv3' )
		).toEqual( { lat: 42.508993, lng: -83.400679, zoom: 17 } );
		expect( googleMapsViewFromLink( 'https://evil.test/maps?ll=1,2&z=3' ) ).toBeNull();
	} );

	it( 'builds a keyless embed that keeps the zoom and language', () => {
		expect( googleMapsEmbedUrl( { lat: 42.5089929, lng: -83.4006792, zoom: 17 }, 'en' ) ).toBe(
			'https://maps.google.com/maps?q=42.508993%2C-83.400679&z=17&hl=en&output=embed'
		);
	} );

	it( 'refuses a location that is not one', () => {
		expect( googleMapsEmbedUrl( { lat: 0, lng: 0 } ) ).toBeNull();
		expect( googleMapsEmbedUrl( { lat: 91, lng: 10 } ) ).toBeNull();
		expect( googleMapsEmbedUrl( { lat: Number.NaN, lng: 10 } ) ).toBeNull();
	} );
} );

describe( 'Wix Events venue location', () => {
	it( 'reads the venue from the phone map image\'s Google Maps search link', () => {
		expect( googleMapsViewFromSearchLink( 'https://www.google.com/maps/search/?api=1&query=48.8566,2.3522' ) ).toEqual( { lat: 48.8566, lng: 2.3522 } );
		expect( googleMapsViewFromSearchLink( 'https://www.google.com/maps/search/?api=1&query=Some+Street' ) ).toBeNull();
		expect( googleMapsViewFromSearchLink( 'https://maps.example.test/maps/search/?query=48.8566,2.3522' ) ).toBeNull();
	} );

	it( 'reads the venue of the one event the warmup data describes', () => {
		const event = ( id: string, lat: number, lng: number ) => ( { id, location: { name: 'Venue', coordinates: { lat, lng } } } );
		expect( wixEventVenueView( JSON.stringify( { appsWarmupData: { events: { event: { event: event( 'e1', 48.8566, 2.3522 ) } } } } ) ) ).toEqual( { lat: 48.8566, lng: 2.3522 } );
		// Several events at different venues: none of them is the page's.
		expect( wixEventVenueView( JSON.stringify( { list: [ event( 'e1', 48.8566, 2.3522 ), event( 'e2', 40.7128, -74.006 ) ] } ) ) ).toBeNull();
		expect( wixEventVenueView( '{"event":{}}' ) ).toBeNull();
		expect( wixEventVenueView( 'not json' ) ).toBeNull();
	} );
} );

/**
 * A Wix-like page. The map wrapper behaves like the real one after the viewer
 * has posted it locations: the map and markers live on `window`.
 */
async function wixEmbedPage( page: Page, options: { mapHasLocation: boolean } ): Promise< void > {
	await page.route( 'https://www.example-hoa.test/**', ( route ) =>
		route.fulfill( {
			contentType: 'text/html',
			body: `<style>body{margin:0;font-family:Georgia,serif}iframe{border:0;display:block}.map{width:640px;height:350px}.tpa{width:180px;height:180px}</style>
				<main>
					<div class="map wixui-google-map"><wix-iframe data-src=""><iframe title="Google Maps" width="100%" height="100%" src="${ MAP_WRAPPER.replace( /&/g, '&amp;' ) }"></iframe></wix-iframe></div>
					<div class="tpa"><iframe class="UkML6" title="PDF File Viewer" width="180" height="180" src="${ APP_WIDGET.replace( /&/g, '&amp;' ) }"></iframe></div>
					<div class="tpa" style="display:none"><iframe title="PDF File Viewer" src="${ APP_WIDGET.replace( /&/g, '&amp;' ) }"></iframe></div>
					<iframe id="html-embed" title="Embedded Content" width="300" height="200" src="${ HTML_EMBED }"></iframe>
				</main>`,
		} )
	);
	await page.route( 'https://static.parastorage.com/**', ( route ) =>
		route.fulfill( {
			contentType: 'text/html',
			body: options.mapHasLocation
				? `<script>
					window.googleMapsInstance = { getZoom: () => 17, getCenter: () => ( { lat: () => 42.5, lng: () => -83.4 } ) };
					window.googleMapsMarkerInstances = [ { getPosition: () => ( { lat: () => 42.5089929, lng: () => -83.4006792 } ), getTitle: () => 'Example HOA' } ];
				</script><a href="https://maps.google.com/maps?ll=42.5,-83.4&z=17&mapclient=apiv3">Open this area in Google Maps</a>`
				: '<p>waiting for the Wix viewer</p>',
		} )
	);
	await page.route( 'https://dev-wix-languages.appspot.com/**', ( route ) =>
		route.fulfill( { contentType: 'text/html', body: '<title>App Unavailable</title>' } )
	);
	await page.route( /filesusr\.com|maps\.google\.com/, ( route ) =>
		route.fulfill( { contentType: 'text/html', body: '<p>embedded</p>' } )
	);
	await page.goto( 'https://www.example-hoa.test/contact-us' );
}

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'Wix runtime embeds at serialization', () => {
	it( 'points a Wix map at a Google Maps embed of the marker the wrapper drew', async ({ newPage }) => {

		{
			const page = await newPage();
			await wixEmbedPage( page, { mapHasLocation: true } );
			await capture.beforeSerialize!( page, { url: page.url(), viewport: 'desktop' } );
			const map = page.locator( 'iframe[title="Google Maps"]' );
			expect( await map.getAttribute( 'src' ) ).toBe(
				'https://maps.google.com/maps?q=42.508993%2C-83.400679&z=17&hl=en&output=embed'
			);
			// The source's size is kept: the wrapper filled its 640x350 box.
			expect( await map.evaluate( ( frame ) => [ frame.getBoundingClientRect().width, frame.getBoundingClientRect().height ] ) ).toEqual( [ 640, 350 ] );
		}
	}, 30_000 );

	it( 'replaces App Market widgets with a visible note and drops their token', async ({ newPage }) => {

		{
			const page = await newPage();
			await wixEmbedPage( page, { mapHasLocation: true } );
			await capture.beforeSerialize!( page, { url: page.url(), viewport: 'desktop' } );
			const notes = page.locator( '[data-blocks-engine-capture-unported-embed="wix"]' );
			expect( await notes.count() ).toBe( 1 );
			expect( await notes.first().textContent() ).toBe( wixEmbedNote( 'PDF File Viewer' ) );
			expect( await notes.first().evaluate( ( note ) => [ note.getBoundingClientRect().width, note.getBoundingClientRect().height ] ) ).toEqual( [ 180, 180 ] );
			const html = await page.content();
			expect( html ).not.toContain( 'instance=' );
			expect( html ).not.toContain( 'appspot.com' );
			// A Wix HTML embed is a public file and keeps working as it is.
			expect( await page.locator( '#html-embed' ).getAttribute( 'src' ) ).toBe( HTML_EMBED );
		}
	}, 30_000 );

	const COMMENTS = '<style>body{margin:0;font-family:SiteFont,Verdana,sans-serif;color:rgb(0,71,255)}h2{margin:0;padding:12px 30px;font-size:22px;font-weight:400}#root{height:220px;box-sizing:border-box;display:flex;flex-direction:column}hr{width:100%;box-sizing:border-box}.empty{flex:1;display:flex;flex-direction:column;justify-content:center;line-height:1.5}.empty div{margin:0 auto;max-width:400px}</style><div id="root"><div></div><h2>Blog comments</h2><hr><div class="empty"><div>No comments yet</div><div>Check back soon.</div></div></div>';
	const appPage = async ( page: Page, body: string ): Promise< void > => {
		await page.route( 'https://dev-wix-languages.appspot.com/**', ( route ) => route.fulfill( { contentType: 'text/html', body } ) );
		await page.setContent( `<style>@font-face{font-family:SiteFont;src:local("Courier New"),local("Liberation Mono"),local("DejaVu Sans Mono")}body{margin:0}h2{font:700 40px serif;margin:20px;color:red}iframe{border:0;display:block;width:600px;height:220px}</style><iframe title="Blog Comments" src="${ APP_WIDGET.replace( /&/g, '&amp;' ) }"></iframe><p style="font-family:SiteFont">After</p>` );
	};

	it( 'rebuilds an App Market widget that only shows text', async ({ newPage }) => {
		const page = await newPage();
		await appPage( page, `<div id="late"></div><script>setTimeout( () => { document.getElementById( 'late' ).outerHTML = ${ JSON.stringify( COMMENTS ) }; }, 300 )</script>` );
		await expect.poll( () => page.frames()[ 1 ].evaluate( () => document.body.innerText ) ).toContain( 'Check back soon.' );
		const lines = ( scope: Page | import('playwright').Frame ) => scope.evaluate( () => [ ...document.querySelectorAll( 'h2, .empty div, [data-blocks-engine-capture-ported-text] div' ) ].filter( ( line ) => ! line.children.length ).map( ( line ) => {
			const box = line.getBoundingClientRect();
			return [ line.textContent, Math.round( box.x ), Math.round( box.y ), Math.round( box.width ), Math.round( box.height ), getComputedStyle( line ).color, getComputedStyle( line ).fontSize ];
		} ) );
		const before = await lines( page.frames()[ 1 ] );
		expect( before ).toHaveLength( 3 );
		await portWixRuntimeEmbeds( page );
		expect( await page.locator( 'iframe, [data-blocks-engine-capture-unported-embed]' ).count() ).toBe( 0 );
		expect( await page.locator( '[data-blocks-engine-capture-ported-text="wix"] h2' ).textContent() ).toBe( 'Blog comments' );
		expect( await page.content() ).not.toContain( 'instance=' );
		expect( await lines( page ) ).toEqual( before );
	}, 30_000 );

	for ( const [ name, extra ] of [
		[ 'a control', '<button>Log in</button>' ],
		[ 'a link', '<a href="https://example.test/">Read more</a>' ],
		[ 'a picture', '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="20" height="20">' ],
		[ 'a drawn background', '<div style="background-image:linear-gradient(red,blue)">Banner</div>' ],
		[ 'more than fits its frame', '<div style="height:900px">Tall</div>' ],
		[ 'a box the page would lay out differently', '<div style="width:123px">Narrow box</div>' ],
	] ) it( `keeps the note for an App Market widget that shows ${ name }`, async ({ newPage }) => {
		const page = await newPage();
		await appPage( page, COMMENTS + extra );
		await portWixRuntimeEmbeds( page );
		expect( await page.locator( '[data-blocks-engine-capture-unported-embed="wix"]' ).textContent() ).toBe( wixEmbedNote( 'Blog Comments' ) );
		expect( await page.locator( 'iframe, [data-blocks-engine-capture-ported-text]' ).count() ).toBe( 0 );
	}, 30_000 );

	it( 'points an App Market map widget at a Google Maps embed of the location in its URL', async ({ newPage }) => {

		{
			const page = await newPage();
			await page.route( /events\.wixapps\.net|maps\.google\.com/, ( route ) =>
				route.fulfill( { contentType: 'text/html', body: '<p>map</p>' } )
			);
			await page.setContent( `<style>body{margin:0}iframe{border:0;display:block;width:640px;height:320px}</style><div data-hook="map"><iframe title="Map" src="${ APP_MAP }"></iframe></div>` );
			await portWixRuntimeEmbeds( page );
			expect( await page.locator( '[data-blocks-engine-capture-unported-embed]' ).count() ).toBe( 0 );
			const map = page.locator( 'iframe[title="Map"]' );
			expect( await map.getAttribute( 'src' ) ).toBe( 'https://maps.google.com/maps?q=51.339695%2C12.373075&z=15&hl=de&output=embed' );
			expect( await map.getAttribute( 'data-blocks-engine-capture-ported-embed' ) ).toBe( 'wix-google-map' );
			expect( await page.content() ).not.toContain( 'instance=' );
		}
	}, 30_000 );

	it( 'replaces App Market custom elements with a same-size visible note', async ({ newPage }) => {

		{
			const page = await newPage();
			// Only the vendor script URL identifies the app; never fetch it.
			await page.route( 'https://bmusic.purplebear.co/**', ( route ) => route.abort() );
			await page.setContent(`<style>body{margin:0}.host{width:240px;height:152px}</style>
				<script src="https://bmusic.purplebear.co/js/wix-plugin/bmusic/wix-plugin.js?appId=9281aa55&appName=Music%20Player"></script>
				<div class="host" data-testid="custom-element"><bmusic-site-widget data-selector="bmusic-id-0"><div id="bmusic-container"></div></bmusic-site-widget></div>`);
			await portWixRuntimeEmbeds(page);
			expect(await page.locator('bmusic-site-widget').count()).toBe(0);
			const note = page.locator('[data-blocks-engine-capture-unported-embed="wix"]');
			expect(await note.textContent()).toBe(wixEmbedNote('Music Player'));
			expect(await note.evaluate((element) => [element.getBoundingClientRect().width, element.getBoundingClientRect().height])).toEqual([240, 152]);
		}
	}, 30_000 );

	it( 'replaces Wix-hosted module custom elements without an App Market script', async ({ newPage }) => {

		{
			const page = await newPage();
			await page.setContent('<style>body{margin:0}.host{width:240px;height:152px}</style><div class="host" data-testid="custom-element"><zeffy-donation-widget></zeffy-donation-widget></div>');
			await portWixRuntimeEmbeds( page );
			expect( await page.locator( 'zeffy-donation-widget' ).count() ).toBe( 0 );
			const note = page.locator( '[data-blocks-engine-capture-unported-embed="wix"]' );
			expect( await note.textContent() ).toBe( wixEmbedNote( 'Zeffy Donation Widget' ) );
			expect( await note.evaluate( ( element ) => [ element.getBoundingClientRect().width, element.getBoundingClientRect().height ] ) ).toEqual( [ 240, 152 ] );
		}
	}, 30_000 );

	it( 'recognizes and removes classic Wix password gates', async ({ newPage }) => {

		{
			const page = await newPage();
			await page.setContent('<main><div id="SM_ROOT_COMP"><p>Please enter the password below.</p><input id="SM_ROOT_COMP_input" type="password"><button>Go</button></div></main>');
			const policy = cleanupPolicy( wixAdapter.liberation?.cleanupRules );
			await applySourceCleanup( page, policy );
			const report = await readSourceCleanup( page, policy );
			expect( report.records.map( record => record.rule ) ).toContain( 'wix-members-gate' );
			expect( await page.locator( '#SM_ROOT_COMP' ).count() ).toBe( 0 );
		}
	}, 30_000 );

	it( 'cleans pinned chat overlays but preserves in-flow widgets and other pinned content', async ({ newPage }) => {

		{
			const page = await newPage();
			const chatFrame = `https://www.wix.com/_partials/wix-chat-widget/?instance=synthetic.${ base64Url( { appDefId: '14517e1a-3ff0-af98-408e-2bd6953c36a2' } ) }`;
			await page.route( '**/*', route => route.fulfill( { body: '' } ) );
			const html = `<style>#pinnedBottomLeft,#pinnedBottomRight{position:fixed;bottom:0}iframe{width:180px;height:60px}</style>
			<div id="pinnedBottomRight"><div id="comp-chat-pinned-layer"><iframe title="Contact support" src="${chatFrame}"></iframe></div><div id="comp-top-pinned-layer"><a href="#">Back to top</a></div><div id="comp-messenger-pinned-layer"><iframe title="Chat" src="https://messenger.example/embed"></iframe></div></div>
			<div id="pinnedBottomLeft"><div id="comp-ai-pinned-layer"><div data-hook="AiAssistantWidgetContainer" role="dialog"><textarea></textarea></div></div><div id="comp-ai-min-pinned-layer"><div data-hook="minimizedChat"><button data-hook="minimizedChatButton" aria-label="Chat with AI"></button></div></div></div>
			<div><iframe title="PDF File Viewer" src="${APP_WIDGET}"></iframe></div>`;
			const canonical = capture.canonicalizeHtml!( html );
			expect( canonical ).not.toContain( 'comp-chat-pinned-layer' );
			expect( canonical ).toContain( 'comp-messenger-pinned-layer' );
			await page.setContent( html );
			const policy = cleanupPolicy( wixAdapter.liberation?.cleanupRules );
			await portWixRuntimeEmbeds(page);
			await applySourceCleanup(page, policy);
			const report = await readSourceCleanup(page, policy);
			expect(await page.locator('#comp-chat-pinned-layer,#comp-ai-pinned-layer,#comp-ai-min-pinned-layer').count()).toBe(0);
			expect(report.records.map(record => record.rule)).toEqual(expect.arrayContaining(['wix-chat-launcher','wix-ai-assistant']));
			expect(await page.locator('[data-blocks-engine-capture-unported-embed="wix"]').count()).toBe(1);
			expect(await page.locator('#comp-top-pinned-layer a').count()).toBe(1);
			expect(await page.locator('#comp-messenger-pinned-layer iframe').count()).toBe(1);
		}
	} );

	it( 'leaves a note, not a blank box, when the map location cannot be read', async ({ newPage }) => {

		{
			const page = await newPage();
			await wixEmbedPage( page, { mapHasLocation: false } );
			await capture.beforeSerialize!( page, { url: page.url(), viewport: 'desktop' } );
			expect( await page.locator( 'iframe[title="Google Maps"]' ).count() ).toBe( 0 );
			expect( await page.locator( '.wixui-google-map [data-blocks-engine-capture-unported-embed="wix"]' ).textContent() ).toBe(
				wixEmbedNote( 'Google Maps' )
			);
		}
	}, 30_000 );

	/**
	 * A Wix page as served: the map's host is empty and its box is reserved. The
	 * viewer mounts the wrapper only once the host nears the viewport, and the
	 * page model (which the document links) holds the map's locations.
	 */
	const MODEL_MAP = { mapData: { locations: [ { latitude: 10, longitude: 20 }, { latitude: 42.5089929, longitude: -83.4006792 } ], defaultLocation: 1, zoom: 12 }, language: 'en' };
	const MODEL_EMBED = 'https://maps.google.com/maps?q=42.508993%2C-83.400679&z=12&hl=en&output=embed';
	async function lazyMapPage( page: Page, options: { mounts?: 'near-viewport'; wrapperKnows?: boolean; model?: unknown; modelFailures?: number; host?: string; hidden?: boolean } ): Promise< void > {
		let failures = options.modelFailures ?? 0;
		await page.route( 'https://siteassets.parastorage.com/**', ( route ) => failures-- > 0
			? route.fulfill( { status: 503, headers: { 'access-control-allow-origin': '*' }, body: 'busy' } )
			: route.fulfill( { contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify( options.model ?? {} ) } ) );
		await page.route( 'https://static.parastorage.com/**', ( route ) => route.fulfill( { contentType: 'text/html', body: options.wrapperKnows
			? '<script>window.googleMapsMarkerInstances = [ { getPosition: () => ( { lat: () => 42.5089929, lng: () => -83.4006792 } ) } ]; window.googleMapsInstance = { getZoom: () => 12 };</script>'
			: '<p>waiting for the Wix viewer</p>' } ) );
		await page.route( /maps\.google\.com/, ( route ) => route.fulfill( { contentType: 'text/html', body: '<p>map</p>' } ) );
		const mount = options.mounts ? `<script>new IntersectionObserver( ( entries, observer ) => { if ( ! entries.some( ( entry ) => entry.isIntersecting ) ) return; observer.disconnect(); setTimeout( () => { document.getElementById( 'comp-map' ).innerHTML = ${ JSON.stringify( `<wix-iframe data-src=""><div class="fill"><iframe title="Google Maps" width="100%" height="100%" frameborder="0" src="${ MAP_WRAPPER }"></iframe></div></wix-iframe>` ) }; }, 300 ); } ).observe( document.getElementById( 'comp-map' ) );</script>` : '';
		await page.route( 'https://www.example-hoa.test/**', ( route ) => route.fulfill( { contentType: 'text/html', body: `<!doctype html><link href="https://siteassets.parastorage.com/pages/pages/thunderbolt?module=thunderbolt-features" as="fetch">
			<style>body{margin:0}.fill{position:absolute;inset:0}.wixui-google-map{position:relative;height:240px;width:320px}</style>
			<div style="height:3000px"></div><div id="comp-map" class="wixui-google-map"${ options.hidden ? ' style="display:none"' : '' }>${ options.host ?? '' }</div>${ mount }` } ) );
		await page.goto( 'https://www.example-hoa.test/contact-us' );
	}
	const MAP_MODEL = { props: { render: { compProps: { 'comp-map': MODEL_MAP } } } };
	const mapIn = ( page: Page ) => page.locator( '#comp-map iframe' );

	it( 'mounts a map the viewer has not scrolled to and ports it', async ({ newPage }) => {
		const page = await newPage();
		await lazyMapPage( page, { mounts: 'near-viewport', wrapperKnows: true } );
		await portWixRuntimeEmbeds( page );
		expect( await mapIn( page ).getAttribute( 'src' ) ).toBe( MODEL_EMBED );
		expect( await page.evaluate( () => scrollY ) ).toBe( 0 );
		// The export states one device's pixel height; the frame still fills the box each device gives it.
		expect( await mapIn( page ).evaluate( ( frame ) => {
			frame.setAttribute( 'height', '450' );
			return frame.getBoundingClientRect().height;
		} ) ).toBe( 240 );
	}, 30_000 );

	it( 'reads a map\'s location from the page model when its wrapper never draws it', async ({ newPage }) => {
		const page = await newPage();
		// One failed request is not an absent model.
		await lazyMapPage( page, { mounts: 'near-viewport', model: MAP_MODEL, modelFailures: 1 } );
		await portWixRuntimeEmbeds( page );
		expect( await mapIn( page ).getAttribute( 'src' ) ).toBe( MODEL_EMBED );
		expect( await page.locator( '[data-blocks-engine-capture-unported-embed]' ).count() ).toBe( 0 );
	}, 30_000 );

	it( 'fills a map box the viewer never mounts from the page model', async ({ newPage }) => {
		const page = await newPage();
		await lazyMapPage( page, { model: MAP_MODEL } );
		await portWixRuntimeEmbeds( page );
		const map = mapIn( page );
		expect( await map.getAttribute( 'src' ) ).toBe( MODEL_EMBED );
		expect( await map.getAttribute( 'title' ) ).toBe( 'Google Maps' );
		expect( await map.evaluate( ( frame ) => [ frame.getBoundingClientRect().width, frame.getBoundingClientRect().height ] ) ).toEqual( [ 320, 240 ] );
	}, 30_000 );

	it( 'leaves the note in a map box that never mounts and has no known location', async ({ newPage }) => {
		const page = await newPage();
		await lazyMapPage( page, {} );
		await portWixRuntimeEmbeds( page );
		expect( await page.locator( '#comp-map [data-blocks-engine-capture-unported-embed="wix"]' ).textContent() ).toBe( wixEmbedNote( 'Google Maps' ) );
	}, 30_000 );

	it( 'leaves a map alone that is hidden here or that the source replaced by a consent message', async ({ newPage }) => {
		const hidden = await newPage();
		await lazyMapPage( hidden, { model: MAP_MODEL, hidden: true } );
		await portWixRuntimeEmbeds( hidden );
		expect( await hidden.locator( '#comp-map' ).innerHTML() ).toBe( '' );
		const blocked = await newPage();
		await lazyMapPage( blocked, { model: MAP_MODEL, host: '<div>Google Maps was blocked due to your cookie settings.</div>' } );
		await portWixRuntimeEmbeds( blocked );
		expect( await blocked.locator( '#comp-map iframe, #comp-map [data-blocks-engine-capture-unported-embed]' ).count() ).toBe( 0 );
	}, 30_000 );

	const EVENT_EMBED = 'https://maps.google.com/maps?q=48.8566%2C2.3522&z=15&hl=fr&output=embed';
	const phoneEventMap = ( mountAfterMs?: number ) => `<!doctype html><html lang="fr"><style>body{margin:0}.map{width:320px}.map img{display:block;width:100%;height:auto}</style>
		<div class="map"><a href="https://www.google.com/maps/search/?api=1&amp;query=48.8566,2.3522" target="_blank"><img id="event-details-page-map" data-hook="map" class="venue" alt="Venue map" width="640" height="360"></a></div>
		${ mountAfterMs === undefined ? '' : `<script>setTimeout(() => { document.querySelector('#event-details-page-map').src = 'https://maps.example.test/static.png'; }, ${ mountAfterMs });</script>` }</html>`;

	it( 'waits for a Wix Events venue map that mounts after hydration', async ({ newPage }) => {
		const page = await newPage();
		await page.route( 'https://maps.example.test/**', ( route ) => route.fulfill( { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"/>' } ) );
		await page.setContent( phoneEventMap( 1_500 ) );
		await portWixRuntimeEmbeds( page );
		expect( await page.locator( 'a > img#event-details-page-map' ).getAttribute( 'src' ) ).toBe( 'https://maps.example.test/static.png' );
		expect( await page.locator( '[data-blocks-engine-capture-ported-embed], [data-blocks-engine-capture-unported-embed]' ).count() ).toBe( 0 );
	}, 30_000 );

	it( 'points a phone venue map that never mounts at a Google Maps embed of its link\'s location', async ({ newPage }) => {
		const page = await newPage();
		await page.route( /maps\.google\.com/, ( route ) => route.fulfill( { contentType: 'text/html', body: '<p>map</p>' } ) );
		await page.setContent( phoneEventMap() );
		await portWixEventMaps( page, 500 );
		expect( await page.locator( 'img#event-details-page-map, .map a' ).count() ).toBe( 0 );
		const map = page.locator( '.map > iframe#event-details-page-map' );
		expect( await map.getAttribute( 'src' ) ).toBe( EVENT_EMBED );
		expect( await map.getAttribute( 'data-blocks-engine-capture-ported-embed' ) ).toBe( 'wix-google-map' );
		// The image's 640x360 box at the column's width.
		expect( await map.evaluate( ( frame ) => [ frame.getBoundingClientRect().width, frame.getBoundingClientRect().height ] ) ).toEqual( [ 320, 180 ] );
	}, 30_000 );

	it( 'fills a desktop venue map that never mounts from the event\'s warmup data, or leaves a note', async ({ newPage }) => {
		const page = await newPage();
		await page.route( /maps\.google\.com/, ( route ) => route.fulfill( { contentType: 'text/html', body: '<p>map</p>' } ) );
		const desktop = ( warmup: unknown ) => `<!doctype html><html lang="fr"><style>body{margin:0}#event-details-page-map{width:600px;height:300px}</style>
			<script type="application/json" id="wix-warmup-data">${ JSON.stringify( warmup ) }</script>
			<div id="event-details-page-map" data-hook="map"></div></html>`;
		await page.setContent( desktop( { appsWarmupData: { events: { event: { event: { id: 'e1', location: { coordinates: { lat: 48.8566, lng: 2.3522 } } } } } } } ) );
		await portWixEventMaps( page, 500 );
		const map = page.locator( '#event-details-page-map > iframe' );
		expect( await map.getAttribute( 'src' ) ).toBe( EVENT_EMBED );
		expect( await map.evaluate( ( frame ) => [ frame.getBoundingClientRect().width, frame.getBoundingClientRect().height ] ) ).toEqual( [ 600, 300 ] );

		await page.setContent( desktop( {} ) );
		await portWixEventMaps( page, 500 );
		expect( await page.locator( '#event-details-page-map iframe' ).count() ).toBe( 0 );
		expect( await page.locator( '[data-blocks-engine-capture-unported-embed="wix"]' ).textContent() ).toBe( wixEmbedNote( 'Map' ) );
	}, 30_000 );
} );
