import { afterAll, describe, expect } from 'vitest';
import { it, test } from '../../test/browser.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Session } from 'node:inspector/promises';
import { chromium, devices, type Page } from 'playwright';
import * as cheerio from 'cheerio';
import { exportWebsiteCapture } from './capture-export.js';
import { wireCapturedDialogs } from './static-dialogs.js';
import { startStaticServer } from './static-server.js';
import { assembleDeviceDocuments, installDeviceSelection, type DeviceDocumentSelection } from './document-selection.js';

const directories: string[] = [];
afterAll( () => { if ( ! process.env.DLA_KEEP_DEVICE_EVIDENCE ) for ( const dir of directories ) rmSync( dir, { recursive: true, force: true } ); } );
const selection: DeviceDocumentSelection = {
	kind: 'device', id: 'neutral-request-identity/v1', documents: [ 'desktop', 'mobile', 'tablet' ], defaultDocument: 'desktop',
	rules: [ { userAgent: 'iPad', document: 'tablet' }, { userAgent: 'iPhone', document: 'mobile' } ],
	evidence: 'Fixture server selects an authored document by request UA, independently of width or pointer.',
};
const linkedCss = 'h1{letter-spacing:3px}body.mobile h1{letter-spacing:4px}';
const fixture = ( key: string ) => {
	const width = key === 'mobile' ? 320 : key === 'tablet' ? 980 : undefined;
	return `<!doctype html><html><head><meta charset="utf-8"><meta id="${ key }-viewport" name="viewport" content="${ width ? `width=${ width },user-scalable=yes` : 'width=device-width,initial-scale=1' }"><title>Neutral device source</title><style>:root{font-size:${ key === 'mobile' ? 20 : key === 'tablet' ? 18 : 16 }px}body{margin:0}body.${ key } .canvas{width:${ width ? `${ width }px` : 'max(980px,100vw)' };height:200px;background:${ key === 'mobile' ? 'red' : key === 'tablet' ? 'green' : 'blue' }}h1{font-size:2rem;margin:0}@media(max-width:980px){.canvas{border:0}}</style><link rel="stylesheet" href="/typography.css"></head><body class="${ key }"><main class="canvas" data-fixture-document="${ key }"><h1>${ key } document</h1></main><script>window.sourceOnly=true</script></body></html>`;
};

function directory(): string {
	const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
	const dir = mkdtempSync( join( parent, 'device-selection-' ) ); directories.push( dir );
	for ( const name of [ 'html', 'html-mobile', 'html-tablet', 'screenshots' ] ) mkdirSync( join( dir, name ) );
	return dir;
}

function exported( dir: string, tablet = true, decorate?: (html: string, key: string) => string ) {
	mkdirSync( join( dir, 'resources' ) );
	writeFileSync( join( dir, 'resources/typography.css' ), linkedCss );
	writeFileSync( join( dir, 'resources/manifest.json' ), JSON.stringify( { version: 1, resources: { 'https://fixture.test/typography.css': { path: 'resources/typography.css', contentType: 'text/css' } }, failures: [] } ) );
	const documentFor = ( key: string ) => decorate ? decorate( fixture( key ), key ) : fixture( key );
	writeFileSync( join( dir, 'html/home.html' ), documentFor( 'desktop' ) );
	writeFileSync( join( dir, 'html-mobile/home.html' ), documentFor( 'mobile' ) );
	if ( tablet ) writeFileSync( join( dir, 'html-tablet/home.html' ), documentFor( 'tablet' ) );
	writeFileSync( join( dir, 'breakpoints.json' ), JSON.stringify( { maxWidth: [ 980 ], minWidth: [ 981 ] } ) );
	writeFileSync( join( dir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { 'https://fixture.test/': {
		html: 'html/home.html', profiles: tablet ? { tablet: { html: 'html-tablet/home.html' } } : {},
		fluid: { applied: 1, unmodelled: 0, canvasFloor: 980, breakpoints: [ 981 ], byKind: { floored: 1 } },
	} } } ) );
	exportWebsiteCapture( { outputDir: dir, sourceUrl: 'https://fixture.test/', platform: 'neutral', summary: {}, failures: [], resolveDocumentSelection: () => selection } );
	return readFileSync( join( dir, 'website/index.html' ), 'utf8' );
}

async function observation( page: Page ) {
	return page.evaluate( () => {
		const canvas = [ ...document.querySelectorAll<HTMLElement>( '.canvas' ) ].find( node => node.getClientRects().length );
		const title = canvas?.querySelector( 'h1' );
		return { selected: canvas?.dataset.fixtureDocument, width: canvas?.getBoundingClientRect().width,
			viewport: document.querySelector( 'meta[name="viewport"]' )?.getAttribute( 'content' ),
			innerWidth, fontSize: title ? getComputedStyle( title ).fontSize : undefined,
			letterSpacing: title ? getComputedStyle( title ).letterSpacing : undefined,
			rootFontSize: getComputedStyle( document.documentElement ).fontSize,
			count: document.querySelectorAll( 'meta[name="viewport"]' ).length,
		};
	} );
}

it.each( [ 'desktop', 'mobile' ] )( 'preserves the %s runtime emoji marker on exported html', ( markedDocument ) => {
	const html = exported( directory(), true, ( document, key ) => key === markedDocument
		? document.replace( '<html>', '<html data-blocks-engine-capture-runtime-emoji="wordpress">' ) : document );
	expect( cheerio.load( html )( 'html' ).attr( 'data-blocks-engine-capture-runtime-emoji' ) ).toBe( 'wordpress' );
} );

it( 'shares split chrome without inventing a landing for a fragment absent from one device', () => {
	const page = ( key: string, chrome: string, details = '' ) => fixture( key ).replace( /<main[\s\S]*?<\/main>/,
		`<header id="masthead">${ chrome }</header><main id="content"><section id="details">${ details }<p id="opening">Opening times</p></section></main>` );
	const marker = ( section: string ) => `<span id="hours" data-blocks-engine-capture-anchor-target="hours" data-blocks-engine-capture-anchor-source-id="${ section }" aria-hidden="true"></span>`;
	const bar = '<nav class="bar"><a id="hours-link" href="#hours">Hours</a></nav>';
	const drawer = '<div class="drawer"><span id="hours-link">Menu</span><button id="close">Close</button></div>';
	const documents = { desktop: page( 'desktop', marker( 'masthead' ) + bar ), mobile: page( 'mobile', drawer ), tablet: page( 'tablet', bar, marker( 'details' ) ) };
	const assemble = ( input: typeof documents ) => assembleDeviceDocuments( input, selection, undefined, () => linkedCss );
	const assembly = assemble( documents );
	expect( assembly.evidence?.devices.mobile, assembly.evidence?.devices.mobile?.reason ).toMatchObject( { outcome: 'collapsed-identity-subset', divergedComponents: 1 } );
	const $ = cheerio.load( assembly.html );
	expect( $( '[data-blocks-engine-capture-device-document]' ) ).toHaveLength( 1 );
	expect( $( '#masthead > #hours' ) ).toHaveLength( 1 );
	expect( $( '#masthead' ).attr( 'data-blocks-engine-capture-device-hide' )?.split( ' ' ) ).toContain( 'mobile' );
	const compactHeader = $( '#masthead--data-blocks-engine-capture-mobile' );
	expect( compactHeader.find( '#close--data-blocks-engine-capture-mobile' ) ).toHaveLength( 1 );
	expect( compactHeader.find( '[data-blocks-engine-capture-anchor-target]' ) ).toHaveLength( 0 );
	expect( $( '#details > #hours--data-blocks-engine-capture-tablet' ).attr( 'data-blocks-engine-capture-responsive-fragment' ) ).toBe( 'hours' );

	// A native target on the compact device is not evidence of absence.
	const nativeTarget = assemble( { ...documents, mobile: page( 'mobile', drawer + '<span id="hours"></span>' ) } );
	expect( nativeTarget.evidence?.devices.mobile.outcome ).toBe( 'dual-structural' );
} );

it( 'preserves default-document JSON-LD during device assembly while removing executable scripts', () => {
	const product = { '@context': 'https://schema.org', '@type': 'Product', name: 'Fixture' };
	const itemList = { '@context': 'https://schema.org', '@type': 'ItemList', itemListElement: [] };
	const html = exported( directory(), true, ( document, key ) => key === 'desktop' ? document.replace( '</head>',
		`<script type="application/ld+json">${ JSON.stringify( product ) }</script><script type="application/ld+json">${ JSON.stringify( itemList ) }</script><script>globalThis.executable = true</script></head>` ) : document );
	const $ = cheerio.load( html );
	const scripts = $( 'script[type="application/ld+json"]' );
	expect( scripts ).toHaveLength( 2 );
	expect( scripts.toArray().map( script => JSON.parse( $( script ).text() ) ) ).toEqual( [ product, itemList ] );
	expect( html ).not.toContain( 'globalThis.executable' );
} );

it.each( [ false, true ] )( 'normalizes each distinct captured document once for assembly and evidence (identical: %s)', async ( identical ) => {
	const session = new Session(); session.connect();
	try {
		await session.post( 'Profiler.enable' );
		await session.post( 'Profiler.startPreciseCoverage', { callCount: true, detailed: false } );
		const dir = directory();
		const html = exported( dir, true, document => ( identical ? fixture( 'desktop' ) : document ).replace(
			'</main>', '</main><div data-note="HS-FORM-FRAME">Authored &amp; marker</div><div class="other-hs-form-frame">Not a form frame</div>'
		) );
		const coverage = await session.post( 'Profiler.takePreciseCoverage' );
		await session.post( 'Profiler.stopPreciseCoverage' );
		const normalization = coverage.result
			.filter( script => script.url.endsWith( '/src/lib/captured-page-html.ts' ) )
			.flatMap( script => script.functions )
			.find( fn => fn.functionName === 'renderedHtml' );
		expect( normalization ).toBeDefined();
		// Measure the actual export owner, without replacing its parser or I/O.
		// Desktop/mobile previously ran twice while tablet ran once.
		expect( normalization!.ranges[ 0 ].count ).toBe( identical ? 1 : 3 );
		const $ = cheerio.load( html );
		expect( $( '[data-blocks-engine-capture-document-scope]' ).toArray().map( node => node.attribs['data-blocks-engine-capture-device-document'] ) ).toEqual( [ 'desktop', 'mobile', 'tablet' ] );
		for ( const key of selection.documents ) expect( $( `[data-blocks-engine-capture-device-document="${ key }"]` ).text() ).toContain( `${ identical ? 'desktop' : key } document` );
		expect( $( '[data-note="HS-FORM-FRAME"]' ) ).toHaveLength( 3 );
		expect( $( '.other-hs-form-frame' ) ).toHaveLength( 3 );
		expect( html ).toContain( 'Authored &amp; marker' );
		expect( $( 'iframe[src*="hsforms"]' ) ).toHaveLength( 0 );
		expect( $( 'html' ) ).toHaveLength( 1 );
		expect( $( 'body' ) ).toHaveLength( 1 );
		expect( html ).not.toContain( 'sourceOnly' );
		expect( JSON.parse( readFileSync( join( dir, 'source-profile.json' ), 'utf8' ) ) ).toMatchObject( { documentsPerRoute: 3, documentSelection: { kind: 'device' } } );
	} finally { session.disconnect(); }
} );

const sharedDocument = ( own: string, extra = '' ) => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>.card{color:red;padding:4px}body{margin:7px}</style><style>${ own }</style>${ extra }</head><body class="site"><div class="card">Hi</div></body></html>`;

it( 'emits shared CSS and root CSS once with a multi-device zero-specificity gate', () => {
	const { html } = assembleDeviceDocuments( { desktop: sharedDocument( '.d{}' ), tablet: sharedDocument( '.t{}' ), mobile: sharedDocument( '.m{}' ) }, selection );
	const $ = cheerio.load( html );
	const styles = $( '[data-blocks-engine-capture-device-style]' );
	expect( styles ).toHaveLength( 4 );
	expect( styles.first().attr( 'data-blocks-engine-capture-device-style' ) ).toBe( 'desktop mobile tablet' );
	expect( styles.first().text() ).toContain( ':where([data-blocks-engine-capture-device-document="desktop"],[data-blocks-engine-capture-device-document="mobile"],[data-blocks-engine-capture-device-document="tablet"]) .card' );
	expect( html.match( /color:red;padding:4px/g ) ).toHaveLength( 1 );
	expect( html.match( /body\{margin:7px\}/g ) ).toHaveLength( 1 );
	for ( const rule of [ '.d{}', '.t{}', '.m{}' ] ) expect( styles.text().split( rule ) ).toHaveLength( 2 );
} );

it.each( [
	{ name: 'disjoint attribute and id targets', crossing: '@media(min-width:1px){[data-zone="other"]{color:blue}}@supports(display:grid){#other{margin:2px}}', shared: true },
	{ name: 'equal-specificity overlapping targets', crossing: '@media(min-width:1px){[data-zone="target"]{color:blue}}', shared: false },
	{ name: 'state selector that can only reach another element', crossing: '#other:hover{color:blue}', shared: true },
	{ name: 'state selector that could reach the target', crossing: ':hover{color:blue}', shared: false },
] )( 'commutes mixed font and ordinary sheets only with DOM proof: $name', ( { crossing, shared } ) => {
	const mixed = '@font-face{font-family:"Neutral";src:url(neutral.woff2)}[data-zone="target"]{color:red}#target{margin:1px}';
	const tail = '[data-zone="target"]{color:green}';
	const document = ( sheets: string[] ) => `<html><head><meta name="viewport" content="width=device-width">${ sheets.map( css => `<style>${ css }</style>` ).join( '' ) }</head><body><div id="target" data-zone="target"></div><div id="other" data-zone="other"></div></body></html>`;
	const $ = cheerio.load( assembleDeviceDocuments( {
		desktop: document( [ mixed, crossing ] ), mobile: document( [ crossing, mixed, tail ] ),
	}, selection ).html );
	const styles = $( '[data-blocks-engine-capture-device-style]' );
	const fonts = styles.filter( ( _, node ) => $( node ).text().includes( '@font-face' ) );
	expect( fonts.toArray().map( node => $( node ).attr( 'data-blocks-engine-capture-device-style' ) ) ).toEqual( shared ? [ 'desktop mobile' ] : [ 'desktop', 'mobile' ] );
	const mobile = styles.toArray().filter( node => $( node ).attr( 'data-blocks-engine-capture-device-style' )!.split( ' ' ).includes( 'mobile' ) );
	expect( $( mobile.at( -1 )! ).text() ).toContain( 'color:green' );
	if ( ! shared ) expect( mobile.map( node => $( node ).text().includes( '@font-face' ) ) ).toEqual( [ false, true, false ] );
} );

it( 'preserves each device cascade across reversed, repeated, linked and interleaved sheets', () => {
	const sequences = { desktop: [ 'a', 'b', 'a', 'link', 'c' ], mobile: [ 'b', 'a', 'c', 'link', 'c' ], tablet: [ 'c', 'a', 'b', 'link', 'a' ] };
	const documents = Object.fromEntries( Object.entries( sequences ).map( ( [ key, sheets ] ) => [ key,
		`<html><head><meta name="viewport" content="width=device-width">${ sheets.map( sheet => sheet === 'link' ? '<link rel="stylesheet" href="/test.css">' : `<style>.${ sheet }{color:red}</style>` ).join( '' ) }</head><body></body></html>`,
	] ) );
	const $ = cheerio.load( assembleDeviceDocuments( documents, selection ).html );
	for ( const [ key, expected ] of Object.entries( sequences ) ) {
		const actual = $( '[data-blocks-engine-capture-device-style]' ).toArray().filter( node => $( node ).attr( 'data-blocks-engine-capture-device-style' )!.split( /\s+/ ).includes( key ) )
			.map( node => node.name === 'link' ? 'link' : /\.([abc])\{/.exec( $( node ).text() )![ 1 ] );
		expect( actual, key ).toEqual( expected );
	}
} );

it( 'emits a stylesheet link shared by device documents once', () => {
	// Neutral source: both devices load the same sheet (with different capture
	// node ids); only desktop loads a second, so that one stays desktop-only.
	const document = ( id: string, extra: string ) => `<html><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/shared.css" crossorigin="anonymous" data-blocks-engine-node-id="${ id }">${ extra }</head><body></body></html>`;
	const $ = cheerio.load( assembleDeviceDocuments( {
		desktop: document( 'n1', '<link rel="stylesheet" href="/wide.css">' ), mobile: document( 'n2', '' ),
	}, selection ).html );
	const links = $( 'link[data-blocks-engine-capture-device-style]' ).toArray().map( node => [ $( node ).attr( 'href' ), $( node ).attr( 'data-blocks-engine-capture-device-style' ), $( node ).attr( 'media' ) ] );
	expect( links ).toEqual( [ [ '/shared.css', 'desktop mobile', 'not all' ], [ '/wide.css', 'desktop', 'not all' ] ] );
} );

it( 'keeps device links with differing media separate', () => {
	const document = ( media: string ) => `<html><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/shared.css" media="${ media }"></head><body></body></html>`;
	const $ = cheerio.load( assembleDeviceDocuments( { desktop: document( 'screen' ), mobile: document( 'print' ) }, selection ).html );
	expect( $( 'link[data-blocks-engine-capture-device-style]' ).toArray().map( node => $( node ).attr( 'data-blocks-engine-capture-device-style' ) ).sort() ).toEqual( [ 'desktop', 'mobile' ] );
} );

it( 'merges identical body-class projections despite different device body classes', () => {
	const css = 'body.site .card{color:red}body{margin:7px}';
	const document = ( classes: string ) => `<html><head><meta name="viewport" content="width=device-width"><style>${ css }</style></head><body class="${ classes }"><div class="card">Hi</div></body></html>`;
	const $ = cheerio.load( assembleDeviceDocuments( {
		desktop: document( 'site' ), mobile: document( 'site device-mobile-optimized' ),
	}, selection ).html );
	const styles = $( '[data-blocks-engine-capture-device-style]' );
	expect( styles ).toHaveLength( 1 );
	expect( styles.attr( 'data-blocks-engine-capture-device-style' ) ).toBe( 'desktop mobile' );
	expect( styles.text() ).toContain( ':where([data-blocks-engine-capture-device-document="desktop"],[data-blocks-engine-capture-device-document="mobile"]).site .card{color:red}' );
	expect( styles.text().match( /body\{margin:7px\}/g ) ).toHaveLength( 1 );
} );

it( 'keeps differing body-class projections separate', () => {
	const document = ( classes: string ) => `<html><head><meta name="viewport" content="width=device-width"><style>.site{padding:7px}body.site .card{color:red}</style></head><body class="${ classes }"></body></html>`;
	const $ = cheerio.load( assembleDeviceDocuments( { desktop: document( 'site' ), mobile: document( 'phone' ) }, selection ).html );
	const styles = $( '[data-blocks-engine-capture-device-style]' );
	expect( styles ).toHaveLength( 2 );
	expect( styles.filter( '[data-blocks-engine-capture-device-style="desktop"]' ).text() ).toContain( ':where(body).site{padding:7px}' );
	expect( styles.filter( '[data-blocks-engine-capture-device-style="mobile"]' ).text() ).not.toContain( ':where(body).site' );
} );

it( 'does not merge sheets with different media even when body classes do not affect projection', () => {
	const documents = { desktop: sharedDocument( '.d{}' ), mobile: sharedDocument( '.m{}' ).replace( 'class="site"', 'class="phone"' ), tablet: sharedDocument( '.t{}' ).replace( '<style>', '<style media="print">' ) };
	const $ = cheerio.load( assembleDeviceDocuments( documents, selection ).html );
	expect( $( '[data-blocks-engine-capture-device-style]' ) ).toHaveLength( 5 );
} );

it( 'counts only the documents a route ships once devices reconcile into the default', () => {
	const variants = ( decorate?: ( html: string, key: string ) => string ) => {
		const dir = directory(); exported( dir, true, decorate );
		return JSON.parse( readFileSync( join( dir, 'capture-receipt.json' ), 'utf8' ) ).routes[ 0 ].responsiveVariants;
	};
	const shared = variants( html => html.replace( /<h1>\w+ document<\/h1>/, '<h1 id="title">Shared document</h1>' ).replace( /data-fixture-document="\w+"/, 'id="canvas"' ) );
	expect( shared ).toMatchObject( { variants: 1, outcome: 'collapsed-identity-subset', devices: { mobile: { outcome: 'collapsed-identity-subset' }, tablet: { outcome: 'collapsed-identity-subset' } } } );
	expect( variants() ).toMatchObject( { variants: 3 } );
} );

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'portable source-owned document selection', () => {
	it.for( [ 'phone', 'desktop' ] )( 'ships a form once when the %s document splits a field row the other device shares', async ( split, { newPage } ) => {
		const cell = ( column: string, inner: string ) => `<div style="grid-column:${ column }">${ inner }</div>`;
		const row = ( cells: string ) => `<div class="row" style="display:grid;grid-template-columns:repeat(12,1fr)">${ cells }</div>`;
		const field = ( id: string, column: string ) => cell( column, `<label id="${ id }-label" for="${ id }">${ id }</label><input id="${ id }" name="${ id }">` );
		const form = ( rows: string ) => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>body{margin:0}.rows{display:flex;flex-direction:column;gap:10px}label{display:block}</style></head><body><main id="contact"><form id="order"><div class="rows">${ rows }</div></form></main></body></html>`;
		const message = row( cell( '1 / span 12', '<textarea id="message" name="message"></textarea>' ) );
		const shared = form( row( field( 'first', '1 / span 6' ) + field( 'last', '7 / span 6' ) ) + message );
		const stacked = form( row( field( 'first', '1 / span 12' ) ) + row( field( 'last', '1 / span 12' ) ) + message );
		const [ desktop, mobile ] = split === 'phone' ? [ shared, stacked ] : [ stacked, shared ];
		const phoneSelection = { ...selection, documents: [ 'desktop', 'mobile' ], rules: [ { userAgent: 'iPhone', document: 'mobile' } ] };
		const assembly = assembleDeviceDocuments( { desktop, mobile }, phoneSelection );
		expect( assembly.evidence?.devices.mobile ).toMatchObject( { outcome: 'collapsed-identity-subset', divergedComponents: 0 } );
		const $ = cheerio.load( assembly.html );
		expect( $( 'form' ) ).toHaveLength( 1 );
		expect( $( 'input, textarea' ).toArray().map( node => $( node ).attr( 'name' ) ) ).toEqual( [ 'first', 'last', 'message' ] );
		const html = installDeviceSelection( assembly.html, assembly );
		for ( const [ userAgent, sideBySide ] of [ [ 'NeutralDesktop', split === 'phone' ], [ 'Neutral iPhone', split === 'desktop' ] ] as const ) {
			const page = await newPage( { userAgent, viewport: { width: 1024, height: 900 } } );
			await page.setContent( html );
			const [ first, last, text ] = await page.evaluate( () => [ 'first', 'last', 'message' ].map( id => {
				const box = document.getElementById( id )!.getBoundingClientRect();
				return { left: Math.round( box.left ), top: Math.round( box.top ) };
			} ) );
			if ( sideBySide ) expect( [ last.top, last.left > first.left ], userAgent ).toEqual( [ first.top, true ] );
			else expect( [ last.left, last.top > first.top ], userAgent ).toEqual( [ first.left, true ] );
			expect( text.top, userAgent ).toBeGreaterThan( last.top );
			await page.close();
		}
	} );

	it( 'keeps each field cell under one row wrapper when the phone document splits a row', async ( { newPage } ) => {
		const cell = ( id: string, row: number, column: string, inner: string ) => `<div class="cell ${ id }-cell" style="grid-row:${ row } / span 1;grid-column:${ column }">${ inner }</div>`;
		const field = ( id: string, column: string, control = `<input id="${ id }" name="${ id }">` ) =>
			cell( `${ id }-label`, 1, column, `<label for="${ id }">${ id }</label>` ) + cell( id, 2, column, control );
		const row = ( cells: string ) => `<div class="row" style="display:grid;grid-auto-rows:minmax(min-content, max-content) 1fr;width:100%">${ cells }</div>`;
		const form = ( rows: string ) => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>body,div{margin:0}#page :where(.other)-layer{display:block}.cols{display:flex;flex-direction:column;gap:var(--row-spacing,24px)}.row{grid-template-columns:repeat(12,minmax(0,1fr));column-gap:16px}input,textarea{display:block;width:100%;box-sizing:border-box}textarea{height:120px}</style></head><body><main id="contact"><form id="order"><div class="cols">${ rows }</div></form></main></body></html>`;
		const note = '<textarea id="note" name="note"></textarea>';
		const desktop = form( row( field( 'first', '1 / span 6' ) + field( 'note', '7 / span 6', note ) ) + row( field( 'email', '1 / span 12' ) ) );
		const mobile = form( row( field( 'first', '1 / span 12' ) ) + row( field( 'note', '1 / span 12', note ) ) + row( field( 'email', '1 / span 12' ) ) );
		const assembly = assembleDeviceDocuments( { desktop, mobile }, { ...selection, documents: [ 'desktop', 'mobile' ], rules: [ { userAgent: 'iPhone', document: 'mobile' } ] } );
		expect( assembly.evidence?.devices.mobile ).toMatchObject( { outcome: 'collapsed-identity-subset', divergedComponents: 0 } );
		const $ = cheerio.load( assembly.html );
		expect( $( 'input, textarea' ).toArray().map( node => $( node ).attr( 'name' ) ) ).toEqual( [ 'first', 'note', 'email' ] );
		expect( $( '.cell' ).toArray().map( node => $( node ).parent().parent().hasClass( 'cols' ) ) ).toEqual( Array( 6 ).fill( true ) );
		const html = installDeviceSelection( assembly.html, assembly );
		for ( const [ userAgent, width, source ] of [ [ 'NeutralDesktop', 1440, desktop ], [ 'Neutral iPhone', 390, mobile ] ] as const ) {
			const page = await newPage( { userAgent, viewport: { width, height: 900 } } );
			const boxes = ( content: string ) => page.setContent( content ).then( () => page.evaluate( () => Array.from( document.querySelectorAll( '.cell' ), node => {
				const box = node.getBoundingClientRect();
				return [ node.classList[ 1 ], Math.round( box.left ), Math.round( box.top ), Math.round( box.width ), Math.round( box.height ) ].join( ' ' );
			} ) ) );
			expect( await boxes( html ), userAgent ).toEqual( await boxes( source ) );
			await page.close();
		}
	} );

	it( 'gives a popup both devices share the styles of the device that shows it', async ( { newPage } ) => {
		const phoneSelection = { ...selection, documents: [ 'desktop', 'mobile' ], rules: [ { userAgent: 'iPhone', document: 'mobile' } ] };
		const source = '<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><main id="page"><button id="join">Join</button></main></body></html>';
		const assembly = assembleDeviceDocuments( { desktop: source, mobile: source }, phoneSelection );
		const popup = ( device: string, css: string ) => ( {
			status: 'captured' as const, trigger: { id: 'join', selector: '#join', tag: 'button', label: 'Join', ariaHaspopup: 'dialog', dataBindings: {} },
			dialog: { selector: '#signup', tag: 'div', ariaModal: true, html: '<div id="signup">Form</div>', htmlBytes: 27, htmlTruncated: false, css, device },
		} );
		const wired = wireCapturedDialogs( installDeviceSelection( assembly.html, assembly ), [ popup( 'desktop', '#signup{width:700px}' ), popup( 'mobile', '#signup{width:280px}' ) ] );
		for ( const [ userAgent, width ] of [ [ 'NeutralDesktop', 700 ], [ 'Neutral iPhone', 280 ] ] as const ) {
			const page = await newPage( { userAgent, viewport: { width: 1024, height: 900 } } );
			await page.setContent( wired );
			await page.locator( '#join' ).click();
			expect( ( await page.locator( '#signup' ).boundingBox() )?.width, userAgent ).toBe( width );
			// Styles only one device recorded still reach the other.
			await page.setContent( wireCapturedDialogs( installDeviceSelection( assembly.html, assembly ), [ popup( 'mobile', '#signup{width:280px}' ) ] ) );
			await page.locator( '#join' ).click();
			expect( ( await page.locator( '#signup' ).boundingBox() )?.width, userAgent ).toBe( 280 );
			await page.close();
		}

		// The one shared form keeps each device's own placement of its fields.
		const field = ( id: string, area: string ) => `<div style="grid-area:${ area }"><label for="${ id }">${ id }</label><input id="${ id }" name="${ id }" style="display:block;width:100%;box-sizing:border-box"></div>`;
		const row = ( cells: string ) => `<div style="display:grid;grid-template-columns:repeat(12,minmax(0,1fr))">${ cells }</div>`;
		const form = ( rows: string ) => `<div id="signup" style="width:240px"><form id="order"><div>${ rows }</div></form></div>`;
		const formPopup = ( device: string, html: string ) => {
			const state = popup( device, '' );
			return { ...state, dialog: { ...state.dialog, html, htmlBytes: html.length } };
		};
		const wide = form( row( field( 'first', '1 / 1 / span 1 / span 6' ) + field( 'last', '1 / 7 / span 1 / span 6' ) ) );
		const narrow = form( row( field( 'first', '1 / 1 / span 1 / span 12' ) ) + row( field( 'last', '1 / 1 / span 1 / span 12' ) ) );
		// A phone form with a control of its own cannot share one: the panel stays as captured.
		const longer = form( row( field( 'first', '1 / 1 / span 1 / span 12' ) ) + row( field( 'last', '1 / 1 / span 1 / span 12' ) ) + row( field( 'phone', '1 / 1 / span 1 / span 12' ) ) );
		for ( const [ userAgent, phone, width ] of [ [ 'NeutralDesktop', narrow, 120 ], [ 'Neutral iPhone', narrow, 240 ], [ 'Neutral iPhone', longer, 120 ] ] as const ) {
			const page = await newPage( { userAgent, viewport: { width: 1024, height: 900 } } );
			await page.setContent( wireCapturedDialogs( installDeviceSelection( assembly.html, assembly ), [ formPopup( 'desktop', wide ), formPopup( 'mobile', phone ) ] ) );
			await page.locator( '#join' ).click();
			expect( await page.locator( 'input' ).evaluateAll( nodes => nodes.map( node => [ ( node as HTMLInputElement ).name, node.getBoundingClientRect().width ] ) ), userAgent ).toEqual( [ [ 'first', width ], [ 'last', width ] ] );
			await page.close();
		}
	} );

	it( 'activates shared and device-only styles once for each selected identity', async ({ newPage }) => {
		const assembly = assembleDeviceDocuments( {
			desktop: sharedDocument( '.card{border-top:1px solid blue}' ), mobile: sharedDocument( '.card{border-top:2px solid blue}' ), tablet: sharedDocument( '.card{border-top:3px solid blue}' ),
		}, selection );
		const html = installDeviceSelection( assembly.html, assembly );

		{
			for ( const [ key, userAgent, border ] of [ [ 'desktop', 'NeutralDesktop', '1px' ], [ 'mobile', 'iPhone', '2px' ], [ 'tablet', 'iPad', '3px' ] ] ) {
				const page = await newPage( { userAgent } );
				await page.setContent( html );
				const actual = await page.evaluate( () => {
					const key = document.documentElement.getAttribute( 'data-blocks-engine-capture-selected-document' );
					const card = document.querySelector( `[data-blocks-engine-capture-device-document="${ key }"] .card` )!;
					const style = getComputedStyle( card );
					return { key, color: style.color, padding: style.padding, border: style.borderTopWidth, margin: getComputedStyle( document.body ).margin,
						active: document.querySelectorAll( 'style[data-blocks-engine-capture-source-media]:not([data-blocks-engine-capture-device-style])' ).length };
				} );
				expect( actual ).toEqual( { key, color: 'rgb(255, 0, 0)', padding: '4px', border, margin: '7px', active: 2 } );
				await page.close();
			}
		}
	} );
	it( 'states each learned width condition once and leaves no empty conditions behind', async ({ newPage }) => {
		const boxes = Array.from( { length: 20 }, ( _, index ) => `[data-blocks-engine-capture-fluid-segment="desktop-${ index }"]` );
		const rule = ( box: string, declaration: string ) => `:is(#data-blocks-engine-capture-fluid-specificity, ${ box }) { ${ declaration } !important; }`;
		const learned = boxes.map( box => [ [ '(max-width:799px)', 40 ], [ '(min-width:800px)', 60 ] ].map( ( [ media, size ] ) =>
			`@media ${ media } {\n${ rule( box, `width: ${ size }px` ) }\n}\n@media ${ media } {\n${ rule( box, `height: ${ Number( size ) / 2 }px` ) }\n}` ).join( '\n' ) ).join( '\n' );
		const source = fixture( 'desktop' ).replace( '</head>', `<style data-blocks-engine-capture-fluid-rules>${ learned }</style><style>@media (min-width:1px){.box{color:red}}@layer base{}</style></head>` )
			.replace( '</main>', `${ boxes.map( box => `<div class="box" ${ box.slice( 1, -1 ) }></div>` ).join( '' ) }</main>` );
		const { html } = assembleDeviceDocuments( { desktop: source }, { ...selection, documents: [ 'desktop' ], rules: [] } );
		const $ = cheerio.load( html );
		const css = $( 'style[data-blocks-engine-capture-fluid-rules]' ).text();
		expect( css.match( /@media/g ) ).toHaveLength( 2 );
		expect( $( 'style' ).text() ).not.toMatch( /@media[^{]*\{\s*\}/ );
		expect( $( 'style' ).text() ).toContain( '@layer base' );
		const page = await newPage( {} );
		await page.setContent( html.replaceAll( 'media="not all"', '' ) );
		for ( const [ viewport, size ] of [ [ 700, [ 40, 20 ] ], [ 900, [ 60, 30 ] ] ] as const ) {
			await page.setViewportSize( { width: viewport, height: 600 } );
			expect( await page.locator( '.box' ).evaluateAll( nodes => nodes.map( node => [ node.getBoundingClientRect().width, node.getBoundingClientRect().height ] ) ) ).toEqual( boxes.map( () => size ) );
		}
	} );

	it( 'gives a shared box the geometry each device learned for it', async ({ newPage }) => {
		const source = ( key: string, segment: string, height: number ) => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style data-blocks-engine-capture-fluid-rules>@media (min-width:1px){:is(#data-blocks-engine-capture-fluid-specificity, [data-blocks-engine-capture-fluid-segment="${ segment }"]) { height: ${ height }px !important; }}</style></head><body class="${ key }"><main id="content"><p id="intro">Shared content</p><div id="gallery" data-blocks-engine-capture-fluid-segment="${ segment }"></div></main></body></html>`;
		const { html, evidence } = assembleDeviceDocuments( { desktop: source( 'desktop', 'desktop-0', 60 ), mobile: source( 'mobile', 'mobile-4', 25 ) }, { ...selection, documents: [ 'desktop', 'mobile' ], rules: [ { userAgent: 'iPhone', document: 'mobile' } ] } );
		expect( evidence!.devices.mobile!.outcome ).toBe( 'collapsed-identity-subset' );
		expect( html ).not.toContain( 'capture-reconcile' );
		const page = await newPage( {} );
		for ( const [ key, height ] of [ [ 'desktop', 60 ], [ 'mobile', 25 ] ] as const ) {
			const $ = cheerio.load( html );
			$( 'html' ).attr( 'data-blocks-engine-capture-selected-document', key );
			$( `style[data-blocks-engine-capture-device-style="${ key }"]` ).removeAttr( 'media' );
			await page.setContent( $.html() );
			expect( await page.locator( '#gallery' ).evaluateAll( nodes => nodes.map( node => node.getBoundingClientRect().height ) ) ).toEqual( [ height ] );
		}
	} );

	it( 'preserves class-only body box styling on the real selected body', async ({ newPage }) => {
		const decorate = ( html: string, key: string ) => {
			const $ = cheerio.load( html );
			const index = [ 'desktop', 'mobile', 'tablet' ].indexOf( key );
			$( 'body' ).addClass( `body-identity-${ key }` );
			$( 'head' ).append( `<style>@media screen{.body-identity-${ key }{margin:${ 11 + index * 7 }px;background:rgb(${ 20 + index * 30 },40,60);padding:3px;overflow-x:hidden}.body-identity-${ key } .canvas{color:rgb(70,80,90)}}</style>` );
			return $.html();
		};
		const dir = directory(); exported( dir, true, decorate );
		const site = await startStaticServer( join( dir, 'website' ) );

		try {
			for ( const [ key, userAgent ] of [ [ 'desktop', 'NeutralDesktop' ], [ 'mobile', 'Neutral iPhone' ], [ 'tablet', 'Neutral iPad' ] ] ) {
				const page = await newPage( { userAgent, viewport: { width: 1440, height: 900 } } );
				const read = () => page.evaluate( () => {
					const style = getComputedStyle( document.body );
					const canvas = Array.from( document.querySelectorAll<HTMLElement>( '.canvas' ) ).find( node => node.getClientRects().length )!;
					return { margin: style.margin, padding: style.padding, background: style.backgroundColor, overflowX: style.overflowX,
						x: canvas.getBoundingClientRect().x, y: canvas.getBoundingClientRect().y, color: getComputedStyle( canvas ).color };
				} );
				await page.setContent( decorate( fixture( key ), key ) );
				const expected = await read();
				await page.goto( site.url );
				expect.soft( await read(), key ).toEqual( expected );
				await page.context().close();
			}
		} finally {  await site.close(); }
	}, 60_000 );

	it( 'renders the default document where the selection runtime never runs', async ({ newContext }) => {
		const dir = directory(); const html = exported( dir );
		const visibility = cheerio.load( html )( 'style[data-blocks-engine-capture-device-visibility]' ).text();
		expect( visibility ).toContain( `html:not([data-blocks-engine-capture-selected-document]) [data-blocks-engine-capture-device-document="${ selection.defaultDocument }"]{display:contents!important}` );
		const site = await startStaticServer( join( dir, 'website' ) );

		try {
			// The block editor canvas renders this markup without the selection
			// runtime, so nothing ever sets data-blocks-engine-capture-selected-document. Disabling
			// scripts reproduces that consumer without depending on WordPress.
			const context = await newContext( { javaScriptEnabled: false, viewport: { width: 1440, height: 900 } } );
			const page = await context.newPage();
			await page.goto( site.url );
			const seen = await page.evaluate( () => ( {
				selected: document.documentElement.getAttribute( 'data-blocks-engine-capture-selected-document' ),
				displays: Object.fromEntries( [ ...document.querySelectorAll<HTMLElement>( '[data-blocks-engine-capture-device-document]' ) ]
					.map( node => [ node.getAttribute( 'data-blocks-engine-capture-device-document' ), getComputedStyle( node ).display ] ) ),
				canvas: [ ...document.querySelectorAll<HTMLElement>( '.canvas' ) ].find( node => node.getClientRects().length )?.dataset.fixtureDocument,
				painted: document.body.scrollHeight,
			} ) );
			expect( seen.selected ).toBeNull();
			expect( seen.displays ).toEqual( Object.fromEntries( selection.documents.map( key =>
				[ key, key === selection.defaultDocument ? 'contents' : 'none' ] ) ) );
			expect( seen.canvas ).toBe( selection.defaultDocument );
			expect( seen.painted ).toBeGreaterThan( 0 );
			await context.close();
		} finally {  await site.close(); }
	}, 60_000 );

	it( 'selects three request identities on static hosting before paint and keeps identity through resize', async ({ serve, newContext }) => {
		const dir = directory(); const html = exported( dir );
		const serialized = cheerio.load( html );
		expect( serialized( 'meta[name="viewport"]' ) ).toHaveLength( 1 );
		const visibility = serialized( 'style[data-blocks-engine-capture-device-visibility]' ).text();
		for ( const key of selection.documents ) expect( visibility ).toContain( `html[data-blocks-engine-capture-selected-document="${ key }"] [data-blocks-engine-capture-device-document="${ key }"]{display:contents!important}` );
		const selector = serialized( 'script[data-blocks-engine-capture-device-selection]' ).text();
		expect( selector ).not.toMatch( /appendChild|insertBefore|createElement\(['"](?:meta|style|script)['"]\)|new\s+URL|\.src\s*=/ );
		expect( html ).not.toContain( 'sourceOnly' );
		expect( html ).not.toContain( '@media(max-width:980px){.data-blocks-engine-capture-desktop-document' );
		const profile = JSON.parse( readFileSync( join( dir, 'source-profile.json' ), 'utf8' ) );
		expect( profile ).toMatchObject( { documentsPerRoute: 3, switchWidth: null, switchWidthSource: 'not-applicable', documentSelection: { kind: 'device' } } );
		expect( JSON.parse( readFileSync( join( dir, 'capture-receipt.json' ), 'utf8' ) ).document_scope_classes ).toContain( 'data-blocks-engine-capture-tablet-document' );
		const scopes = cheerio.load( html )( '[data-blocks-engine-capture-document-scope]' );
		expect( scopes ).toHaveLength( 3 );
		expect( scopes.toArray().map( node => node.attribs['data-blocks-engine-capture-device-document'] ) ).toEqual( [ 'desktop', 'mobile', 'tablet' ] );
		const staticSite = await startStaticServer( join( dir, 'website' ) );
		const { server: source } = await serve(( req, res ) => {
			if ( req.url === '/typography.css' ) { res.setHeader( 'content-type', 'text/css' ); res.end( linkedCss ); return; }
			res.setHeader( 'content-type', 'text/html' ); res.end( fixture( /iPad/.test( req.headers['user-agent'] ?? '' ) ? 'tablet' : /iPhone/.test( req.headers['user-agent'] ?? '' ) ? 'mobile' : 'desktop' ) );
		});

		const origin = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }`;

		const { defaultBrowserType: _iphoneType, ...iphone } = devices['iPhone 17'];
		const { defaultBrowserType: _ipadType, ...ipad } = devices['iPad (gen 7)'];
		const cases = [
			{ key: 'desktop', options: { userAgent: 'NeutralDesktop', isMobile: false, hasTouch: false }, widths: [ 390, 768, 980, 981, 1440 ] },
			{ key: 'desktop', options: { userAgent: 'NeutralDesktop', isMobile: false, hasTouch: true }, widths: [ 768 ] },
			{ key: 'mobile', options: iphone, widths: [ 768, 1440 ] },
			{ key: 'tablet', options: ipad, widths: [ 768, 1440 ] },
		];
		const rows = [];
		try {
			for ( const test of cases ) for ( const width of test.widths ) {
				const context = await newContext( { ...test.options, viewport: { width, height: 900 } } );
				await context.addInitScript( () => {
					const frames: unknown[] = []; ( window as unknown as { framesProof: unknown[] } ).framesProof = frames;
					function observeFrame() {
						const node = [ ...document.querySelectorAll<HTMLElement>( '.canvas' ) ].find( element => element.getClientRects().length );
						if ( node ) frames.push( { selected: node.dataset.fixtureDocument, innerWidth, width: node.getBoundingClientRect().width, viewport: document.querySelector( 'meta[name="viewport"]' )?.getAttribute( 'content' ), letterSpacing: getComputedStyle( node.querySelector( 'h1' )! ).letterSpacing } );
						if ( frames.length < 3 ) requestAnimationFrame( observeFrame );
					}
					requestAnimationFrame( observeFrame );
				} );
				const page = await context.newPage();
				await page.goto( origin ); const expected = await observation( page );
				await page.goto( staticSite.url, { waitUntil: 'load' } );
				const actual = await observation( page );
				expect( actual ).toEqual( expected );
				expect( actual.selected ).toBe( test.key ); expect( actual.count ).toBe( 1 );
				await page.waitForFunction( () => ( window as unknown as { framesProof: unknown[] } ).framesProof.length >= 3 );
				const frames = await page.evaluate( () => ( window as unknown as { framesProof: Array<{selected: string; innerWidth: number; width: number; viewport: string}> } ).framesProof );
				for ( const frame of frames ) expect( frame ).toMatchObject( { selected: test.key, innerWidth: actual.innerWidth, width: actual.width, viewport: actual.viewport, letterSpacing: actual.letterSpacing } );
				if ( test.key === 'mobile' ) expect( actual.innerWidth ).toBe( 320 );
				if ( test.key === 'desktop' ) expect( actual.width ).toBe( Math.max( 980, width ) );
				if ( test.options.hasTouch && test.key === 'desktop' ) expect( await page.evaluate( () => matchMedia( '(pointer:coarse)' ).matches ) ).toBe( true );
				await page.setViewportSize( { width: 500, height: 900 } );
				expect( ( await observation( page ) ).selected ).toBe( test.key );
				if ( test.key === 'mobile' ) expect( ( await observation( page ) ).innerWidth ).toBe( 320 );
				if ( process.env.DLA_KEEP_DEVICE_EVIDENCE ) await page.screenshot( { path: join( dir, `${ test.key }-${ width }-${ test.options.hasTouch }.png` ) } );
				rows.push( { key: test.key, requested: width, hasTouch: test.options.hasTouch, actual, frames } );
				await context.close();
			}
			writeFileSync( join( dir, 'browser-proof.json' ), JSON.stringify( rows, null, 2 ) );
			// A host such as WordPress prints its own viewport meta in place of the exported one.
			writeFileSync( join( dir, 'website', 'host.html' ), html.replace( /<meta name="viewport"[^>]*>/, '<meta name="viewport" content="width=device-width, initial-scale=1" />' ) );
			const hosted = await newContext( iphone );
			const hostPage = await hosted.newPage();
			await hostPage.goto( new URL( 'host.html', staticSite.url ).href, { waitUntil: 'load' } );
			expect( await observation( hostPage ) ).toMatchObject( { selected: 'mobile', innerWidth: 320 } );
			await hosted.close();
		} finally {  await staticSite.close();  }
	}, 60_000 );

	it( 'overlays source root ownership in a host document before paint and retains authored media provenance', async ({ newPage }) => {
		const dir = directory();
		const keys = [ 'desktop', 'mobile', 'tablet' ];
		const html = exported( dir, true, ( document, key ) => {
			const $ = cheerio.load( document );
			$( 'html' ).attr( 'class', `source-html-shared source-html-${ key }` ).attr( 'style',
				`--source-mode:${ key };--${ key }-html-only:${ key };${ key === 'tablet' ? '' : `color:rgb(11,22,33)${ key === 'mobile' ? '!important' : '' };` }` );
			$( 'body' ).addClass( 'source-body-shared' ).attr( 'style', `--source-body-mode:${ key };--${ key }-body-only:${ key }` );
			$( 'style' ).attr( 'media', 'screen' );
			$( 'link[rel="stylesheet"]' ).attr( 'media', 'screen and (min-width: 0px), print' );
			return $.html();
		} );
		const $ = cheerio.load( html );
		// Neutral embedding shell: stale source tokens coexist with unrelated
		// host state before DLA's synchronous head/body scripts execute.
		$( 'html' ).attr( 'class', `host-html source-html-shared ${ keys.map( key => `source-html-${ key }` ).join( ' ' ) }` ).attr( 'style',
			`--HostTheme:stable!important;isolation:isolate;--source-mode:stale;color:red;${ keys.map( key => `--${ key }-html-only:stale;` ).join( '' ) }` );
		$( 'body' ).attr( 'class', `host-body source-body-shared ${ keys.join( ' ' ) }` ).attr( 'style',
			`--host-surface:anchored!important;outline-offset:7px;--source-body-mode:stale;${ keys.map( key => `--${ key }-body-only:stale;` ).join( '' ) }` );
		for ( const node of $( '[data-blocks-engine-capture-device-style]' ).toArray() ) {
			expect( $( node ).attr( 'media' ) ).toBe( 'not all' );
			expect( $( node ).attr( 'data-blocks-engine-capture-source-media' ) ).toBe( node.name === 'link' ? 'screen and (min-width: 0px), print' : 'screen' );
		}
		const snapshot = `<script data-neutral-embedding-proof>function embeddingSnapshot(){
function root(node,kind){return {classes:Array.from(node.classList),host:node.style.getPropertyValue(kind==='html'?'--HostTheme':'--host-surface'),hostPriority:node.style.getPropertyPriority(kind==='html'?'--HostTheme':'--host-surface'),other:node.style.getPropertyValue(kind==='html'?'isolation':'outline-offset'),source:node.style.getPropertyValue(kind==='html'?'--source-mode':'--source-body-mode'),color:node.style.getPropertyValue('color'),colorPriority:node.style.getPropertyPriority('color'),exclusive:['desktop','mobile','tablet'].map(function(key){return node.style.getPropertyValue('--'+key+'-'+kind+'-only');})};}
return {selected:document.documentElement.getAttribute('data-blocks-engine-capture-selected-document'),html:root(document.documentElement,'html'),body:root(document.body,'body'),viewport:document.querySelector('meta[name="viewport"]').content,innerWidth:innerWidth,letterSpacing:getComputedStyle(document.querySelector('[data-blocks-engine-capture-device-document="'+document.documentElement.getAttribute('data-blocks-engine-capture-selected-document')+'"] h1')).letterSpacing};}
window.embeddingBeforeFrame=embeddingSnapshot();window.embeddingFrames=[];function frame(){window.embeddingFrames.push(embeddingSnapshot());if(window.embeddingFrames.length<3)requestAnimationFrame(frame);}requestAnimationFrame(frame);</script>`;
		// A parser-time consumer probe, after the selected roots and trees exist;
		// it neither supplies nor repairs selection/viewport/host state.
		$( 'body' ).append( snapshot );
		writeFileSync( join( dir, 'website/index.html' ), $.html() );
		const site = await startStaticServer( join( dir, 'website' ) );
		const { defaultBrowserType: _iphone, ...iphone } = devices['iPhone 17'];
		const { defaultBrowserType: _ipad, ...ipad } = devices['iPad (gen 7)'];
		const rows = [];
		try {
			for ( const item of [ { key: 'desktop', options: { userAgent: 'NeutralDesktop', hasTouch: true } }, { key: 'mobile', options: iphone }, { key: 'tablet', options: ipad } ] ) {
				const page = await newPage( { ...item.options, viewport: { width: 1440, height: 900 } } );
				await page.goto( site.url );
				await page.waitForFunction( () => ( window as unknown as { embeddingFrames: unknown[] } ).embeddingFrames.length === 3 );
				const proof = await page.evaluate( () => {
					const windowProof = window as unknown as { embeddingBeforeFrame: unknown; embeddingFrames: unknown[] };
					return { before: windowProof.embeddingBeforeFrame, frames: windowProof.embeddingFrames };
				} ) as { before: any; frames: any[] };
				for ( const state of [ proof.before, ...proof.frames ] ) {
					expect( state.selected ).toBe( item.key );
					expect( state.html.classes.sort() ).toEqual( [ 'host-html', 'source-html-shared', `source-html-${ item.key }` ].sort() );
					expect( state.body.classes.sort() ).toEqual( [ 'host-body', 'source-body-shared', item.key ].sort() );
					expect( state.html ).toMatchObject( { host: 'stable', hostPriority: 'important', other: 'isolate', source: item.key,
						color: item.key === 'tablet' ? '' : 'rgb(11, 22, 33)', colorPriority: item.key === 'mobile' ? 'important' : '' } );
					expect( state.body ).toMatchObject( { host: 'anchored', hostPriority: 'important', other: '7px', source: item.key } );
					expect( state.html.exclusive ).toEqual( keys.map( key => key === item.key ? item.key : '' ) );
					expect( state.body.exclusive ).toEqual( keys.map( key => key === item.key ? item.key : '' ) );
					expect( state.viewport ).toBe( item.key === 'mobile' ? 'width=320,user-scalable=yes' : item.key === 'tablet' ? 'width=980,user-scalable=yes' : 'width=device-width,initial-scale=1' );
					if ( item.key === 'mobile' ) expect( state.innerWidth ).toBe( 320 );
				}
				// The selected linked sheet blocks rendering, not later parser-time
				// scripts: every painted frame carries its typography.
				for ( const state of proof.frames ) expect( state.letterSpacing ).toBe( item.key === 'mobile' ? '4px' : '3px' );
				const activeMedia = await page.locator( 'link[data-blocks-engine-capture-source-media]:not([data-blocks-engine-capture-device-style])' ).evaluateAll( nodes => nodes.map( node => ( { media: node.getAttribute( 'media' ), source: node.getAttribute( 'data-blocks-engine-capture-source-media' ) } ) ) );
				expect( activeMedia ).toEqual( [ { media: 'screen and (min-width: 0px), print', source: 'screen and (min-width: 0px), print' } ] );
				expect( await page.locator( '[data-blocks-engine-capture-document-scope]' ).count() ).toBe( 3 );
				rows.push( { profile: item.key, ...proof, activeMedia } );
				await page.context().close();
			}
			writeFileSync( join( dir, 'embedding-proof.json' ), JSON.stringify( rows, null, 2 ) );
		} finally {  await site.close(); }
	}, 60_000 );

	it( 'marks a single device document boundary without manufacturing another identity', async () => {
		const dir = directory();
		writeFileSync( join( dir, 'html/home.html' ), fixture( 'desktop' ) );
		writeFileSync( join( dir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { 'https://fixture.test/': { html: 'html/home.html' } } } ) );
		exportWebsiteCapture( { outputDir: dir, sourceUrl: 'https://fixture.test/', platform: 'neutral', summary: {}, failures: [], resolveDocumentSelection: () => ( { ...selection, documents: [ 'desktop' ], rules: [] } ) } );
		const $ = cheerio.load( readFileSync( join( dir, 'website/index.html' ), 'utf8' ) );
		expect( $( '[data-blocks-engine-capture-document-scope]' ) ).toHaveLength( 1 );
		expect( $( '[data-blocks-engine-capture-device-document]' ).attr( 'data-blocks-engine-capture-device-document' ) ).toBe( 'desktop' );
		expect( $( '[data-blocks-engine-capture-device-unavailable]' ) ).toHaveLength( 0 );
	} );

	it( 'emits the relocated declared stylesheet without constructing another asset reference', async ({ newPage }) => {
		const dir = directory(); const html = exported( dir ); const $ = cheerio.load( html );
		mkdirSync( join( dir, 'website/relocated' ) );
		writeFileSync( join( dir, 'website/relocated/source.css' ), linkedCss );
		$( 'link[data-blocks-engine-capture-device-style]' ).attr( 'href', '/relocated/source.css' );
		writeFileSync( join( dir, 'website/index.html' ), $.html() );
		const site = await startStaticServer( join( dir, 'website' ) );
		try {
			const page = await newPage( { userAgent: 'NeutralDesktop', viewport: { width: 768, height: 900 } } );
			await page.goto( site.url );
			expect( ( await observation( page ) ).letterSpacing ).toBe( '3px' );
			const active = page.locator( 'link[data-blocks-engine-capture-source-media]:not([data-blocks-engine-capture-device-style])' );
			expect( await active.count() ).toBe( 1 );
			expect( await active.getAttribute( 'href' ) ).toBe( '/relocated/source.css' );
			expect( await active.getAttribute( 'media' ) ).toBe( 'all' );
			expect( await active.getAttribute( 'data-blocks-engine-capture-source-media' ) ).toBe( 'all' );
		} finally {  await site.close(); }
	} );

	it( 'keeps an inline theme sheet for every device when one copy has a stray closing parenthesis', async ({ newPage }) => {
		// Browsers drop only the declaration with the stray `)`; the custom
		// properties beside it still define the theme for that device.
		const theme = ( key: string ) => `<style>:root{--accent:252,207,126}.shadow{--shd:0 1px 4px rgba(0,0,0,0.6);${ key === 'mobile' ? '' : ');' }}h1{color:rgb(var(--accent))}</style>`;
		const dir = directory();
		const html = exported( dir, true, ( source, key ) => source.replace( '</head>', `${ theme( key ) }</head>` ) );
		const $ = cheerio.load( html );
		const devices = $( 'style[data-blocks-engine-capture-device-style]' ).toArray()
			.filter( node => $( node ).text().includes( '--accent' ) )
			.flatMap( node => $( node ).attr( 'data-blocks-engine-capture-device-style' )!.split( ' ' ) );
		expect( devices.sort() ).toEqual( [ 'desktop', 'mobile', 'tablet' ] );
		const site = await startStaticServer( join( dir, 'website' ) );
		try {
			for ( const userAgent of [ 'NeutralDesktop', 'Neutral iPad', 'Neutral iPhone' ] ) {
				const page = await newPage( { userAgent } ); await page.goto( site.url );
				const visible = page.locator( '.canvas h1' ).filter( { visible: true } );
				expect( await visible.evaluate( node => getComputedStyle( node ).color ), userAgent ).toBe( 'rgb(252, 207, 126)' );
			}
		} finally {  await site.close(); }
	} );

	it( 'shows a device whose document was not captured the default document, and reports the loss', async ({ newPage }) => {
		const dir = directory(); exported( dir, false );
		const receipt = JSON.parse( readFileSync( join( dir, 'capture-receipt.json' ), 'utf8' ) );
		expect( receipt.sourceProfile.documentSelection.routes[ 0 ].missing ).toEqual( [ 'tablet' ] );
		const site = await startStaticServer( join( dir, 'website' ) );
		try {
			const open = async ( userAgent: string ) => { const page = await newPage( { userAgent } ); await page.goto( site.url ); return observation( page ); };
			const tablet = await open( 'Neutral iPad' );
			expect( tablet.selected ).toBe( 'desktop' );
			expect( tablet ).toEqual( await open( 'NeutralDesktop' ) );
			expect( ( await open( 'Neutral iPhone' ) ).selected ).toBe( 'mobile' );
		} finally {  await site.close(); }
	} );

	it( 'activates every route\'s ordered device styles from one document runtime before paint', async ({ serve, newContext }) => {
		// Neutral multi-route, multi-style source: equal-specificity inline rules and
		// linked sheets only resolve correctly in document order, and media-scoped
		// styles keep their authored conditions.
		const keys = [ 'desktop', 'mobile', 'tablet' ];
		const routes = [ { url: 'https://fixture.test/', file: 'home', path: '' }, { url: 'https://fixture.test/menu/', file: 'menu', path: 'menu/' } ];
		const sheets: Record<string, string> = { '/base.css': '.card{margin:5px}h1{font-size:30px}', '/wide.css': '.card{margin:9px;background-color:rgb(1,2,3)}h1{letter-spacing:2px}' };
		const source = ( key: string, route: string ) => {
			const index = keys.indexOf( key ); const width = key === 'mobile' ? 320 : key === 'tablet' ? 980 : undefined;
			return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="${ width ? `width=${ width }` : 'width=device-width,initial-scale=1' }"><title>${ route }</title>` +
				`<style>h1{color:rgb(200,0,0);margin:0}</style><link rel="stylesheet" href="/base.css"><style>h1{color:rgb(${ index * 40 },${ route === 'menu' ? 90 : 60 },0)}</style>` +
				`<link rel="stylesheet" href="/wide.css" media="(min-width: 700px)"><style media="(max-width: 699px)">.card{padding:${ 3 + index }px}</style>` +
				`<style>.card{border:${ index + 1 }px solid rgb(0,0,${ route === 'menu' ? 150 : 100 })}</style></head>` +
				`<body class="${ key }"><main class="canvas" data-fixture-document="${ key }"><h1>${ key } ${ route }</h1><p class="card">${ route }</p></main></body></html>`;
		};
		const dir = directory();
		mkdirSync( join( dir, 'resources' ) );
		for ( const [ path, css ] of Object.entries( sheets ) ) writeFileSync( join( dir, `resources${ path }` ), css );
		writeFileSync( join( dir, 'resources/manifest.json' ), JSON.stringify( { version: 1, failures: [], resources: Object.fromEntries( Object.keys( sheets ).map( path => [ `https://fixture.test${ path }`, { path: `resources${ path }`, contentType: 'text/css' } ] ) ) } ) );
		const entries: Record<string, unknown> = {};
		for ( const route of routes ) {
			writeFileSync( join( dir, `html/${ route.file }.html` ), source( 'desktop', route.file ) );
			writeFileSync( join( dir, `html-mobile/${ route.file }.html` ), source( 'mobile', route.file ) );
			writeFileSync( join( dir, `html-tablet/${ route.file }.html` ), source( 'tablet', route.file ) );
			entries[ route.url ] = { html: `html/${ route.file }.html`, profiles: { tablet: { html: `html-tablet/${ route.file }.html` } } };
		}
		writeFileSync( join( dir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		exportWebsiteCapture( { outputDir: dir, sourceUrl: 'https://fixture.test/', platform: 'neutral', summary: {}, failures: [], resolveDocumentSelection: () => selection } );

		const counts = routes.map( route => {
			const $ = cheerio.load( readFileSync( join( dir, 'website', route.path, 'index.html' ), 'utf8' ) );
			return { route: route.file, deviceStyles: $( '[data-blocks-engine-capture-device-style]' ).length, runtimes: $( 'script[data-blocks-engine-capture-device-selection]' ).length,
				activators: $( 'script[data-blocks-engine-capture-device-styles]' ).length, documentWrites: $( 'script' ).toArray().filter( node => /document\.write/.test( $( node ).text() ) ).length };
		} );
		// Four inline styles per device (two identical across devices) plus two
		// links that every device shares: a linked sheet is emitted once.
		writeFileSync( join( dir, 'device-style-counts.json' ), JSON.stringify( counts, null, 2 ) );
		expect( counts ).toEqual( routes.map( route => ( { route: route.file, deviceStyles: keys.length * 4 - 2 + 2, runtimes: 1, activators: 0, documentWrites: 0 } ) ) );

		const { server: origin } = await serve(( request, response ) => {
			const [ path ] = ( request.url ?? '/' ).split( '?' );
			if ( sheets[ path ] ) { response.setHeader( 'content-type', 'text/css' ); response.end( sheets[ path ] ); return; }
			const userAgent = request.headers[ 'user-agent' ] ?? '';
			response.setHeader( 'content-type', 'text/html' );
			response.end( source( /iPad/.test( userAgent ) ? 'tablet' : /iPhone/.test( userAgent ) ? 'mobile' : 'desktop', path.startsWith( '/menu' ) ? 'menu' : 'home' ) );
		});

		const originUrl = `http://127.0.0.1:${ ( origin.address() as { port: number } ).port }/`;
		const site = await startStaticServer( join( dir, 'website' ) ); const siteUrl = site.url.replace( /\/?$/, '/' );

		const { defaultBrowserType: _phoneType, ...phone } = devices['iPhone 17'];
		const { defaultBrowserType: _tabletType, ...tablet } = devices['iPad (gen 7)'];
		const profiles = [ { key: 'desktop', options: { userAgent: 'NeutralDesktop' }, widths: [ 390, 1440 ] }, { key: 'mobile', options: phone, widths: [ 390 ] }, { key: 'tablet', options: tablet, widths: [ 768 ] } ];
		const rows = [];
		try {
			for ( const profile of profiles ) for ( const width of profile.widths ) for ( const route of routes ) {
				const context = await newContext( { ...profile.options, viewport: { width, height: 900 } } );
				// Slow stylesheets prove the selected sheets block first paint.
				await context.route( '**/*', async request => {
					if ( request.request().resourceType() === 'stylesheet' ) await new Promise( resolve => setTimeout( resolve, 300 ) );
					await request.continue();
				} );
				await context.addInitScript( () => {
					const read = () => {
						const canvas = [ ...document.querySelectorAll<HTMLElement>( '.canvas' ) ].find( node => node.getClientRects().length );
						if ( ! canvas ) return undefined;
						const title = getComputedStyle( canvas.querySelector( 'h1' )! ), card = getComputedStyle( canvas.querySelector( '.card' )! );
						return { selected: canvas.dataset.fixtureDocument, innerWidth, color: title.color, fontSize: title.fontSize, letterSpacing: title.letterSpacing,
							margin: card.margin, padding: card.padding, border: card.borderTop, background: card.backgroundColor };
					};
					const frames: unknown[] = []; Object.assign( window, { readDeviceStyles: read, deviceStyleFrames: frames } );
					const frame = () => { const state = read(); if ( state ) frames.push( state ); if ( frames.length < 3 ) requestAnimationFrame( frame ); };
					requestAnimationFrame( frame );
				} );
				const page = await context.newPage();
				const settled = () => page.evaluate( () => ( window as unknown as { readDeviceStyles: () => unknown } ).readDeviceStyles() );
				await page.goto( originUrl + route.path, { waitUntil: 'load' } ); const expected = await settled();
				await page.goto( siteUrl + route.path, { waitUntil: 'load' } );
				await page.waitForFunction( () => ( window as unknown as { deviceStyleFrames: unknown[] } ).deviceStyleFrames.length >= 3 );
				const actual = await settled();
				const frames = await page.evaluate( () => ( window as unknown as { deviceStyleFrames: unknown[] } ).deviceStyleFrames );
				const media = await page.evaluate( () => [ ...document.querySelectorAll( '[data-blocks-engine-capture-source-media]' ) ].map( node => ( {
					device: node.getAttribute( 'data-blocks-engine-capture-device-style' ), media: node.getAttribute( 'media' ), source: node.getAttribute( 'data-blocks-engine-capture-source-media' ) } ) ) );
				expect( actual ).toEqual( expected );
				expect( ( actual as { selected: string } ).selected ).toBe( profile.key );
				for ( const state of frames ) expect( state ).toEqual( actual );
				// Each selected style is active once, in place of its inert
				// declaration (a parsed inert copy would double its CSS); all
				// others stay inert.
				const $ = cheerio.load( readFileSync( join( dir, 'website', route.path, 'index.html' ), 'utf8' ) );
				const declared = $( '[data-blocks-engine-capture-source-media]' ).toArray().map( node => ( {
					device: $( node ).attr( 'data-blocks-engine-capture-device-style' ) ?? null, media: $( node ).attr( 'media' ) ?? null, source: $( node ).attr( 'data-blocks-engine-capture-source-media' ) ?? null } ) );
				expect( declared.every( node => node.device && node.media === 'not all' ) ).toBe( true );
				expect( media ).toEqual( declared.map( node => node.device!.split( /\s+/ ).includes( profile.key ) ? { device: null, media: node.source, source: node.source } : node ) );
				rows.push( { profile: profile.key, width, route: route.file, actual } );
				await context.close();
			}
			const context = await newContext( { javaScriptEnabled: false, viewport: { width: 1440, height: 900 } } );
			const page = await context.newPage();
			for ( const route of routes ) {
				await page.goto( siteUrl + route.path );
				expect( await page.evaluate( () => ( {
					inert: [ ...document.querySelectorAll( '[data-blocks-engine-capture-device-style]' ) ].every( node => node.getAttribute( 'media' ) === 'not all' ),
					activated: document.querySelectorAll( '[data-blocks-engine-capture-source-media]:not([data-blocks-engine-capture-device-style])' ).length,
					color: getComputedStyle( document.querySelector( '[data-blocks-engine-capture-device-document="desktop"] h1' )! ).color,
				} ) ) ).toEqual( { inert: true, activated: 0, color: 'rgb(0, 0, 0)' } );
			}
			await context.close();
			writeFileSync( join( dir, 'device-style-proof.json' ), JSON.stringify( rows, null, 2 ) );
		} finally {  await site.close();  }
	}, 120_000 );

	it( 'retains a source-declared width transition at 800 despite a 980 geometry floor', async ({ serve, newPage }) => {
		const dir = directory();
		const widthDocument = ( key: string ) => `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}.canvas{width:max(980px,100vw);height:200px}@media(max-width:980px){h1{color:blue}}</style></head><body><${ key === 'narrow' ? 'article' : 'main' } class="canvas" data-fixture-document="${ key }"><h1>${ key }</h1>${ key === 'narrow' ? '<aside>Narrow navigation</aside>' : '' }</${ key === 'narrow' ? 'article' : 'main' }></body></html>`;
		writeFileSync( join( dir, 'html/home.html' ), widthDocument( 'wide' ) ); writeFileSync( join( dir, 'html-mobile/home.html' ), widthDocument( 'narrow' ) );
		writeFileSync( join( dir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { 'https://fixture.test/': { html: 'html/home.html', fluid: { canvasFloor: 980, applied: 1, unmodelled: 0, breakpoints: [], byKind: {} } } } } ) );
		exportWebsiteCapture( { outputDir: dir, sourceUrl: 'https://fixture.test/', platform: 'neutral', summary: {}, failures: [], resolveDocumentSelection: () => ( { kind: 'width', switchWidth: 800, evidence: 'Fixture changes its tree at matchMedia(max-width:800px) within the same request identity' } ) } );
		expect( JSON.parse( readFileSync( join( dir, 'source-profile.json' ), 'utf8' ) ) ).toMatchObject( { switchWidth: 800, switchWidthSource: 'observed', documentSelection: { kind: 'width' } } );
		const { server: source } = await serve(( _request, response ) => {
			response.setHeader( 'content-type', 'text/html' );
			const body = ( key: string ) => widthDocument( key ).match( /<body>([\s\S]*)<\/body>/ )![ 1 ];
			response.end( widthDocument( 'wide' ).replace( '</body>', `<script>var query=matchMedia('(max-width:800px)');function render(){document.body.innerHTML=query.matches?${ JSON.stringify( body( 'narrow' ) ) }:${ JSON.stringify( body( 'wide' ) ) };}query.addEventListener('change',render);render();</script></body>` ) );
		});

		const origin = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }`;
		const site = await startStaticServer( join( dir, 'website' ) );
		try {
			const page = await newPage( { userAgent: 'NeutralDesktop', viewport: { width: 800, height: 900 } } );
			for ( const url of [ origin, site.url ] ) {
				await page.setViewportSize( { width: 800, height: 900 } );
				await page.goto( url ); expect( ( await observation( page ) ).selected ).toBe( 'narrow' );
				await page.setViewportSize( { width: 801, height: 900 } );
				await page.waitForFunction( () => [ ...document.querySelectorAll<HTMLElement>( '.canvas' ) ].some( node => node.dataset.fixtureDocument === 'wide' && node.getClientRects().length ) );
				expect( ( await observation( page ) ).selected ).toBe( 'wide' );
				await page.setViewportSize( { width: 900, height: 900 } ); expect( ( await observation( page ) ).selected ).toBe( 'wide' );
			}
			const phoneUA = await newPage( { userAgent: devices['iPhone 17'].userAgent, viewport: { width: 900, height: 900 } } );
			await phoneUA.goto( site.url );
			expect( ( await observation( phoneUA ) ).selected ).toBe( 'wide' );
			expect( await phoneUA.locator( 'html' ).getAttribute( 'data-blocks-engine-capture-selected-document' ) ).toBeNull();
		} finally {  await site.close();  }
	} );
} );

it( 'reconciles three request identities with rendered text and native cascade parity', async ({ newContext }) => {
	const documents = Object.fromEntries( selection.documents.map( key => [ key, `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>
	body:not(.phone) .gated{color:rgb(180, 0, 0)}body.phone .gated{color:rgb(0, 0, 180)}
	.important{color:rgb(0, 120, 0)!important}.left,.right{display:block}#article{font-size:23px}[id="article"]{letter-spacing:2px}
	</style></head><body class="${ key === 'mobile' ? 'phone' : key }">
	<header id="header">${ key !== 'mobile' ? '<nav id="menu"><a id="home">Home</a><a id="about">About</a></nav>' : '' }</header>
	<section id="shared"><h1 id="heading" class="gated">Shared heading</h1><p id="paragraph" style="font-size:${ key === 'mobile' ? 21 : key === 'tablet' ? 19 : 17 }px">Shared paragraph</p><p id="priority" class="important" style="color:${ key === 'mobile' ? 'red' : 'blue' }">Priority</p></section>
	<main id="content"><div class="left">${ key === 'desktop' ? '<article id="article"><p>Article content</p></article>' : '' }</div><div class="center">${ key === 'tablet' ? '<article id="article"><p>Article content</p></article>' : '' }</div><div class="right">${ key === 'mobile' ? '<article id="article"><p>Article content</p></article>' : '' }</div></main>
	<aside id="${ key }-only">${ key } only</aside></body></html>` ] ) );
	const assembly = assembleDeviceDocuments( documents, selection );

	{
		for ( const key of selection.documents ) {
			const context = await newContext( { userAgent: key === 'tablet' ? 'iPad' : key === 'mobile' ? 'iPhone' : 'Desktop' } );
			try {
				const page = await context.newPage();
				const observe = () => page.evaluate( () => ( {
					text: document.body.innerText,
					article: ( ( style ) => [ style.fontSize, style.letterSpacing ] )( getComputedStyle( [ ...document.querySelectorAll<HTMLElement>( 'article' ) ].find( node => node.getClientRects().length )! ) ),
					styles: [ 'heading', 'paragraph', 'priority' ].map( id => {
						const style = getComputedStyle( document.getElementById( id )! );
						return [ style.color, style.fontSize ];
					} ),
				} ) );
				await page.setContent( documents[ key ] );
				const expected = await observe();
				await page.setContent( installDeviceSelection( assembly.html, assembly ) );
				expect( await observe(), key ).toEqual( expected );
				expect( await page.locator( '#shared' ).count() ).toBe( 1 );
			} finally { await context.close(); }
		}
	}
	expect( assembly.evidence?.outcome ).toBe( 'collapsed-identity-subset' );
	expect( assembly.evidence?.devices.mobile.divergedComponents ).toBeGreaterThan( 0 );
	// Prior assembly emitted every source element plus one wrapper per device.
	const before = Object.values( documents ).reduce( ( count, html ) => count + cheerio.load( html )( 'body *' ).length + 1, 0 );
	const after = cheerio.load( assembly.html )( 'body *' ).length;
	expect( { before, after } ).toEqual( { before: 45, after: 22 } );
	// A third identity that cannot map is not discarded or counted as merged.
	const mixed = assembleDeviceDocuments( { ...documents, tablet: fixture( 'tablet' ) }, selection );
	expect( mixed.evidence?.devices.tablet ).toMatchObject( { outcome: 'dual-structural', reason: 'No shared stable element identities' } );
	expect( mixed.evidence?.devices.mobile.outcome ).toBe( 'collapsed-identity-subset' );
	const mixedDom = cheerio.load( mixed.html );
	expect( mixedDom( '[data-blocks-engine-capture-device-document="tablet"]' ) ).toHaveLength( 1 );
	expect( mixedDom( '[data-blocks-engine-capture-device-document="mobile"]' ) ).toHaveLength( 0 );
} );

it( 'reconciles a phone-only wrapper that has no desktop counterpart', async ({ newContext }) => {
	// A phone layout shows a hover overlay at rest and one more gallery item;
	// neither wrapper exists on desktop, and neither holds a shared component.
	const item = ( key: string ) => `<div id="item-a" class="item"><div class="content"><p>Shared item</p></div>${ key === 'mobile' ? '<div class="overlay"><button id="like-a">Like</button></div>' : '' }</div>`;
	// The extra item's id repeats in the phone document, so it is not an identity either.
	const extra = ( key: string ) => key === 'mobile' ? '<div id="item-b" class="item"><button id="like-b">Like extra</button></div><span id="item-b"></span>' : '';
	const documents = Object.fromEntries( [ 'desktop', 'mobile' ].map( key => [ key, `<!doctype html><html><head><meta name="viewport" content="${ key === 'mobile' ? 'width=320' : 'width=device-width' }"><style>.overlay{color:rgb(0, 90, 0)}</style></head><body class="${ key }"><section id="gallery"><div id="row">${ item( key ) }${ extra( key ) }</div></section><p id="tail">Tail</p></body></html>` ] ) );
	const pair: DeviceDocumentSelection = { ...selection, documents: [ 'desktop', 'mobile' ], rules: selection.rules.filter( rule => rule.document !== 'tablet' ) };
	const assembly = assembleDeviceDocuments( documents, pair );
	expect( assembly.evidence?.devices.mobile.outcome ).toBe( 'collapsed-identity-subset' );
	expect( cheerio.load( assembly.html )( '#gallery' ) ).toHaveLength( 1 );

	{
		for ( const key of pair.documents ) {
			const context = await newContext( { userAgent: key === 'mobile' ? 'iPhone' : 'Desktop' } );
			try {
				const page = await context.newPage();
				const observe = () => page.evaluate( () => ( {
					text: document.body.innerText,
					overlay: [ ...document.querySelectorAll<HTMLElement>( '.overlay' ) ].filter( node => node.getClientRects().length ).map( node => getComputedStyle( node ).color ),
				} ) );
				await page.setContent( documents[ key ] );
				const expected = await observe();
				await page.setContent( installDeviceSelection( assembly.html, assembly ) );
				expect( await observe(), key ).toEqual( expected );
			} finally { await context.close(); }
		}
	}
} );

it( 'reconciles a component whose ancestor differs only by a class token into one copy (#1605)', async ({ newContext }) => {
	const documents = Object.fromEntries( [ 'desktop', 'mobile' ].map( key => [ key, `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>.extra h2{color:rgb(0, 0, 180)}</style></head><body><div id="root" class="root${ key === 'mobile' ? ' extra' : '' }"><section id="sec"><h2 style="font-size:${ key === 'mobile' ? 18 : 40 }px">Recent work</h2><p>Shared paragraph.</p></section></div></body></html>` ] ) );
	const pair: DeviceDocumentSelection = { ...selection, documents: [ 'desktop', 'mobile' ], rules: selection.rules.filter( rule => rule.document !== 'tablet' ) };
	const assembly = assembleDeviceDocuments( documents, pair );
	expect( assembly.evidence?.devices.mobile ).toMatchObject( { outcome: 'collapsed-identity-subset', divergedComponents: 0 } );
	expect( cheerio.load( assembly.html )( 'h2' ) ).toHaveLength( 1 );

	{
		for ( const key of pair.documents ) {
			const context = await newContext( { userAgent: key === 'mobile' ? 'iPhone' : 'Desktop' } );
			try {
				const page = await context.newPage();
				const observe = () => page.evaluate( () => [ ...document.querySelectorAll<HTMLElement>( 'h2' ) ].filter( node => node.getClientRects().length ).map( node => [ node.closest( '[class~="root"]' )!.className, getComputedStyle( node ).fontSize, getComputedStyle( node ).color ] ) );
				await page.setContent( documents[ key ] );
				const expected = await observe();
				await page.setContent( installDeviceSelection( assembly.html, assembly ) );
				expect( await observe(), key ).toEqual( expected );
			} finally { await context.close(); }
		}
	}
} );
