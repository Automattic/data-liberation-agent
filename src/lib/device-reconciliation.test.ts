import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { devices } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../test/browser.js';
import { safeCapturedPageHtml } from './captured-page-html.js';
import { cascadedValue, deviceStyles, restoredCascade } from './device-cascade.js';
import { deviceSources, mergeDeviceCopies } from './device-copy-merge.js';
import { reconcileDeviceDocuments } from './device-reconciliation.js';
import type { DeviceDocumentSelection } from './document-selection.js';
import { RUNTIME_STATE_CLASSES } from './screenshot/initial-document.js';
import { VIEWPORT_ENTRANCE_ATTRIBUTE as ENTRANCE, withViewportEntrances } from './viewport-entrances.js';

const selection: DeviceDocumentSelection = {
	kind: 'device', id: 'fixture', defaultDocument: 'desktop', documents: [ 'desktop', 'tablet' ],
	rules: [ { userAgent: 'iPad', document: 'tablet' } ], evidence: 'Observed request identities',
};
it( 'reconciles a 4,000-node page across three devices', () => {
	const content = Array.from( { length: 3999 }, ( _, i ) => `<!-- before item --><!-- capture boundary --><p id="item-${ i }">Item ${ i }</p><!-- after item -->` ).join( '' );
	const page = ( width: number ) => `<body><main id="content" style="width:${ width }px">${ content }</main></body>`;
	const result = reconcileDeviceDocuments( { desktop: page( 1200 ), tablet: page( 768 ), phone: page( 390 ) }, {
		...selection, documents: [ 'desktop', 'tablet', 'phone' ],
	} );
	expect( [ ...result.reconciled ], JSON.stringify( result.evidence ) ).toEqual( [ 'tablet', 'phone' ] );
	expect( cheerio.load( result.body )( 'main' ).html() ).toBe( content );
} );

const state = ( width: number, height: number ) => ( {
	attributes: { 'data-active': { before: 'false', after: 'true' } },
	rootMargin: '0px', threshold: [ 0 ], repeat: false,
	cssAnimations: [ { name: 'reveal', timing: { duration: 100 } as EffectTiming, frames: [ { opacity: '0', offset: 0, computedOffset: 0, easing: 'linear', composite: 'auto' }, { opacity: '1', offset: 1, computedOffset: 1, easing: 'linear', composite: 'auto' } ] as ComputedKeyframe[] } ],
	startupContexts: [ { width, height, started: false } ],
} );
const styles = '<style>body{margin:0}#entrance{margin-top:5000px;animation:reveal .1s both paused}@keyframes reveal{from{opacity:0}to{opacity:1}}</style>';
const documentWithEntrance = ( evidence: unknown ) => {
	const $ = cheerio.load( '<body><main id="content"><section id="entrance" data-active="true">Entrance</section></main></body>' );
	$( '#entrance' ).attr( ENTRANCE, JSON.stringify( evidence ) );
	return $.html();
};

describe( 'device cascade compatibility', () => {
	it.each( [
		[ 'outside ancestor', '.outside .card', '<main class="outside"><div class="card"></div></main>', '<main><div class="card"></div></main>', [ [ 0, 'width:12px' ] ] ],
		[ 'sibling', '.lead + .card', '<b class="lead"></b><div class="card"></div>', '<b></b><div class="card"></div>', [ [ 0, 'width:12px' ] ] ],
		[ 'retagged element', 'article.card', '<article class="card"></article>', '<span class="card"></span>', [ [ 0, 'width:12px;display:block' ] ] ],
		[ 'id', '#original', '<div id="original" class="card"></div>', '<div class="card"></div>', [ [ 0, 'width:12px' ] ] ],
		[ 'attribute', '[data-wide]', '<div data-wide class="card"></div>', '<div class="card"></div>', [ [ 0, 'width:12px' ] ] ],
		[ 'classes inside :is()', 'main :is(.other, .card)', '<main><div class="card"></div></main>', '<aside><div class="card"></div></aside>', [ [ 0, 'width:12px' ] ] ],
		[ 'quirks class and id', '#name.card[data-wide]', '<div id="NAME" class="CARD" data-wide></div>', '<div id="NAME" class="CARD"></div>', [ [ 0, 'width:12px' ] ] ],
		[ 'unreadable before filtering', '.card.missing:unrecognized', '<div class="card"></div>', '<div class="card"></div>', 'cannot match .card.missing:unrecognized' ],
		[ 'conditional loss', '.outside .card:hover', '<main class="outside"><div class="card"></div></main>', '<main><div class="card"></div></main>', 'div.card loses width of .outside .card:hover' ],
		[ 'gained rule', 'main .card', '<aside><div class="card"></div></aside>', '<main><div class="card"></div></main>', 'div.card gains width of main .card' ],
		[ 'document scope', ':scope main .card', '<main><div class="card"></div></main>', '<div class="card"></div>', [] ],
		[ 'relative :has()', '.card:has(+ .lead)', '<div class="card"></div><b class="lead"></b>', '<div class="card"></div><b></b>', [ [ 0, 'width:12px' ] ] ],
		[ 'positional selector', '.card:first', '<div class="card"></div>', '<div class="card"></div><div class="card" id="last"></div>', [ [ 0, 'width:12px' ] ] ],
	] )( 'preserves the old cascade for %s', ( name, selector, before, after, expected ) => {
		const options = { quirksMode: name === 'quirks class and id' };
		const own = cheerio.load( `<style>${ selector }{width:12px}</style>${ before }`, options );
		const merged = cheerio.load( after, options );
		const a = own( '[class~="card" i]' ).last().get( 0 )!, b = merged( '[class~="card" i]' ).last().get( 0 )!;
		const styles = deviceStyles( own, undefined )!;
		const restored = restoredCascade( styles, own, merged, [ { own: a, merged: b, style: '' } ] );
		expect( typeof restored === 'string' ? restored : [ ...restored ] ).toEqual( expected );
		let value: string | null | undefined;
		try { value = own( a ).is( selector ) ? '12px' : undefined; } catch { value = null; }
		if ( name === 'conditional loss' ) value = undefined;
		expect( cascadedValue( styles, own, a, 'width' ) ).toBe( value );
	} );

	it( 'merges 60 copies on a long page with 3,000 style rules', () => {
		const rules = Array.from( { length: 3000 }, ( _, i ) => `.layout .unused-${ i }{width:12px}` ).join( '' );
		const page = ( tag: string ) => `<style>${ rules }</style><main class="layout">${ Array.from( { length: 60 }, ( _, i ) => `<section id="copy-${ i }"><${ tag }>Copy ${ i }</${ tag }></section>` ).join( '' ) }<article>${ '<p>Long article text</p>'.repeat( 2500 ) }</article></main>`;
		const desktop = page( 'div' ), tablet = page( 'span' );
		const base = cheerio.load( desktop ), sources = deviceSources( { desktop, tablet }, undefined );
		for ( let i = 0; i < 60; i++ ) {
			const merged = mergeDeviceCopies( base, `copy-${ i }`, 'desktop', [ 'tablet' ], new Set( [ 'tablet' ] ), sources );
			expect( merged?.devices ).toEqual( [ 'tablet' ] );
			expect( cheerio.load( merged!.html )( 'div' ).text() ).toBe( `Copy ${ i }` );
		}
	} );
} );

describe( 'device component reconciliation', () => {
	const document = ( content: string ) => `<!doctype html><html><head><link rel="stylesheet" href="/layout.css"></head><body><main id="content"><p id="intro">Shared content</p>${ content }</main></body></html>`;

	it.each( [ 'desktop', 'tablet' ] )( 'keeps one label before the field when only %s has a hint', hintDevice => {
		const form = ( device: string ) => document( `<form><div><label for="${ device }-email">Email</label><input id="${ device }-email">${ device === hintDevice ? '<small>Required</small>' : '' }</div></form>` );
		const result = reconcileDeviceDocuments( { desktop: form( 'desktop' ), tablet: form( 'tablet' ) }, selection, () => '.field{padding:1em}' );
		const $ = cheerio.load( result.body );
		$( '[data-blocks-engine-capture-device-hide="tablet"]' ).remove();
		expect( $( 'form label, form input' ).toArray().map( node => [ node.tagName, node.attribs.for ?? node.attribs.id ] ) )
			.toEqual( [ [ 'label', 'tablet-email' ], [ 'input', 'tablet-email' ] ] );
	} );

	it( 'ships one component when only one device links the phone number in its text', () => {
		const contact = ( first: string, second: string ) => document( `<div id="details"><p>Registration 123456789</p><p>Phone: ${ first }, weekdays</p><p>Phone: ${ second }, weekdays</p></div>` );
		const link = '<a href="tel:0123456789">0123456789</a>';
		for ( const [ desktop, tablet ] of [ [ contact( '0123456789', '0123456789' ), contact( '0123456789', link ) ], [ contact( '0123456789', link ), contact( '0123456789', '0123456789' ) ] ] ) {
			const $ = cheerio.load( reconcileDeviceDocuments( { desktop, tablet }, selection, () => '' ).body );
			expect( $( '[data-blocks-engine-capture-device-only],[data-blocks-engine-capture-device-hide]' ).length ).toBe( 0 );
			expect( $( '#details p' ).toArray().map( node => $( node ).html() ) ).toEqual( [ 'Registration 123456789', 'Phone: 0123456789, weekdays', `Phone: ${ link }, weekdays` ] );
		}
	} );

	it( 'shows a frame only on the device that has it', () => {
		const frame = ( name: string, height: number ) => `<iframe title="${ name }" src="https://maps.example/${ name }" width="100%" height="${ height }" data-blocks-engine-capture-visual-iframe-src="https://maps.example/${ name }" data-blocks-engine-capture-visual-iframe-width="640" data-blocks-engine-capture-visual-iframe-height="${ height }"></iframe>`;
		const place = ( content: string ) => document( `<section id="place"><p>Find us</p><div id="map"><div id="box">${ content }</div></div></section>` );
		const { body } = reconcileDeviceDocuments( { desktop: place( '<div role="note">No map here</div>' ), tablet: place( frame( 'narrow', 240 ) ) }, selection, () => '' );
		const shown = ( device: string ) => {
			const $ = cheerio.load( safeCapturedPageHtml( `<html><head></head><body>${ body }</body></html>` ).html );
			$( `[data-blocks-engine-capture-device-hide~="${ device }"],[data-blocks-engine-capture-device-only]:not([data-blocks-engine-capture-device-only="${ device }"])` ).remove();
			return $( 'iframe' ).toArray().map( node => node.attribs.title );
		};
		expect( shown( 'desktop' ) ).toEqual( [] );
		expect( shown( 'tablet' ) ).toEqual( [ 'narrow' ] );
	} );

	it( 'ships a player once when its script numbers the frame on each load', () => {
		const player = ( attributes: string, address: string ) => {
			const src = `https://www.youtube.com/embed/abcdefghijk?controls=1&amp;${ address }`;
			return document( `<section id="clip"><p>Our clip</p><div id="player"><div class="frame"><iframe ${ attributes } title="Clip" src="${ src }" width="100%" height="100%" data-blocks-engine-capture-visual-iframe-src="${ src }" data-blocks-engine-capture-visual-iframe-width="320" data-blocks-engine-capture-visual-iframe-height="180"></iframe></div></div></section>` );
		};
		const { body } = reconcileDeviceDocuments( { desktop: player( 'id="widget8"', 'widgetid=7&amp;vf=6' ), tablet: player( '', 'widgetid=1&amp;vf=1' ) }, selection, () => '' );
		const $ = cheerio.load( safeCapturedPageHtml( `<html><head></head><body>${ body }</body></html>` ).html );
		expect( $( 'iframe' ).toArray().map( node => node.attribs.src ) ).toEqual( [ 'https://www.youtube.com/embed/abcdefghijk?controls=1' ] );
		expect( $( '[data-blocks-engine-capture-device-only],[data-blocks-engine-capture-device-hide]' ) ).toHaveLength( 0 );
	} );

	it( 'keeps the grid spacer each device\'s own rules hold open', () => {
		const grid = ( rows: number, height: number, key = `spacer-${ rows }` ) => `<!doctype html><html><head><style>[data-box="spacer-${ rows }"]{height:${ height }px;grid-area:1/1/${ rows }/2}</style></head><body><main id="content"><div><p id="intro">Shared content</p><div data-box="${ key }"></div></div></main></body></html>`;
		const rendered = ( tablet: string, device: string ) => {
			const result = reconcileDeviceDocuments( { desktop: grid( 3, 175 ), tablet }, selection, () => '' );
			expect( [ ...result.reconciled ] ).toEqual( [ 'tablet' ] );
			const $ = cheerio.load( result.body );
			$( `[data-blocks-engine-capture-device-hide~="${ device }"],[data-blocks-engine-capture-device-only]:not([data-blocks-engine-capture-device-only="${ device }"])` ).remove();
			return $( '#content > div' ).children().toArray().map( node => node.attribs.id ?? node.attribs[ 'data-box' ] );
		};
		expect( rendered( grid( 11, 1328 ), 'desktop' ) ).toEqual( [ 'intro', 'spacer-3' ] );
		expect( rendered( grid( 11, 1328 ), 'tablet' ) ).toEqual( [ 'intro', 'spacer-11' ] );
		// One spacer both devices share stays one element.
		expect( reconcileDeviceDocuments( { desktop: grid( 3, 175 ), tablet: grid( 3, 175 ) }, selection, () => '' ).body.match( /data-box/g ) ).toHaveLength( 1 );
	} );

	it( 'preserves tablet field order and hints when only desktop wraps the first row', () => {
		const row = ( id: string, caption: string, hint = '' ) =>
			`<div><label for="${ id }">${ caption }</label><input id="${ id }">${ hint }</div>`;
		const desktop = document( `<form><section>${ row( 'input3', 'Email' ) }</section>${ row( 'input4', 'City' ) }<button>Send</button></form>` );
		const tablet = document( `<form>${ row( 'input6', 'Email' ) }${ row( 'input7', 'City', '<small>Help</small>' ) }<button>Send</button></form>` );
		const result = reconcileDeviceDocuments( { desktop, tablet }, selection, () => '.field{padding:1em}' );
		const $ = cheerio.load( result.reconciled.has( 'tablet' ) ? result.body : tablet );
		$( '[data-blocks-engine-capture-device-hide~="tablet"],[data-blocks-engine-capture-device-only="desktop"]' ).remove();
		expect( $( 'label,input,small' ).toArray().map( node => node.attribs.id ?? $( node ).text() ) )
			.toEqual( [ 'Email', 'input6', 'City', 'input7', 'Help' ] );
	} );

	const city = ( id: string ) => `<div><input id="${ id }"><label for="${ id }">City</label></div>`;
	const email = '<div><input id="email"><label for="email">Email <span>*</span></label></div>';
	const country = ( id: string ) => `<div><select id="${ id }"></select><label for="${ id }">Country</label></div>`;
	it.each( [
		{ kind: 'adds a field', desktop: city( 'input3' ), tablet: '<div><input id="input4"><label for="input4">Name</label></div>' + city( 'input5' ), expected: [ 'Name', 'City' ] },
		{ kind: 'adds a select without an id', desktop: city( 'input3' ), tablet: '<div><label>Country<select name="Country"></select></label></div>' + city( 'input4' ), expected: [ 'Country', 'City' ] },
		{ kind: 'keeps a required marker', desktop: city( 'input3' ) + email, tablet: city( 'input5' ) + email, expected: [ 'City', 'Email *' ] },
		{ kind: 'formats a label', desktop: city( 'input3' ), tablet: city( 'input4' ).replace( 'City', '<b>City</b>' ), expected: [ 'City' ] },
		{ kind: 'reorders a select', desktop: city( 'input3' ) + country( 'input4' ), tablet: country( 'input5' ) + city( 'input6' ), expected: [ 'Country', 'City' ] },
	] )( 'keeps labels in order when a tablet $kind', ( { desktop, tablet, expected } ) => {
		const result = reconcileDeviceDocuments( {
			desktop: document( `<form>${ desktop }</form>` ),
			tablet: document( `<form>${ tablet }</form>` ),
		}, selection, () => '.field{padding:1em}' );
		const $ = cheerio.load( result.body );
		$( '[data-blocks-engine-capture-device-hide="tablet"]' ).remove();
		expect( $( 'form input,form select' ).map( ( _, node ) =>
			node.attribs.id ? $( `label[for="${ node.attribs.id }"]` ).text() : $( node ).closest( 'label' ).text()
		).get() ).toEqual( expected );
	} );

	it.each( [
		{ kind: 'inputs', names: [ 'Name', 'Email', 'Phone', 'Company' ], tags: [ 'input', 'input', 'input', 'input' ] },
		{ kind: 'selects', names: [ 'Title', 'Email', 'Country' ], tags: [ 'select', 'input', 'select' ] },
		{ kind: 'separate labels', names: [ 'Name', 'Email', 'Phone' ], tags: [ 'input', 'input', 'input' ] },
		{ kind: 'a textarea', names: [ 'Topic', 'Name', 'Email', 'Message' ], tags: [ 'select', 'input', 'input', 'textarea' ] },
	] )( 'keeps all fields when overlapping generated ids affect $kind', ( { kind, names, tags } ) => {
		const form = ( start: number ) => document( `<form>${ names.map( ( name, index ) => {
			const id = `input${ start + index }`;
			const separate = kind === 'separate labels' && index !== 1;
			const field = `<${ tags[ index ] } id="${ id }"${ separate ? '' : ` name="${ name }"` }>${ tags[ index ] === 'input' ? '' : `</${ tags[ index ] }>` }`;
			return `<div>${ separate ? `<span>${ field }</span>` : field }<label for="${ id }">${ name }</label></div>`;
		} ).join( '' ) }</form>` );
		const result = reconcileDeviceDocuments( { desktop: form( 3 ), tablet: form( 2 + names.length ) }, selection, () => '.field{padding:1em}' );
		expect( result.reconciled.has( 'tablet' ) ).toBe( true );
		const $ = cheerio.load( result.body );
		$( '[data-blocks-engine-capture-device-hide="tablet"]' ).remove();
		expect( $( 'form input,form textarea,form select' ).map( ( _, node ) =>
			node.attribs.name ?? $( `label[for="${ node.attribs.id }"]` ).text()
		).get() ).toEqual( names );
	} );

	it.each( [
		{ name: 'distinct label ids', count: 1, labelled: true },
		{ name: 'repeated fields', count: 2, labelled: false },
	] )( 'keeps each label attached to its original input for $name', ( { count, labelled } ) => {
		const form = ( prefix: string ) => document( `<form>${ Array.from( { length: count }, ( _, i ) =>
			`<div><input id="${ prefix }${ i }"><label ${ labelled ? `id="${ prefix }-label"` : '' } for="${ prefix }${ i }">Name</label></div>`
		).join( '' ) }</form>` );
		const result = reconcileDeviceDocuments( { desktop: form( 'wide' ), tablet: form( 'small' ) }, selection, () => '.field{padding:1em}' );
		const $ = cheerio.load( result.body );
		const fields = labelled ? [ 'small0', 'wide0' ] : [ 'small0', 'small1', 'wide0', 'wide1' ];
		expect( $( 'input' ).map( ( _, node ) => node.attribs.id ).get().sort() ).toEqual( fields );
		expect( $( 'label' ).map( ( _, node ) => node.attribs.for ).get().sort() ).toEqual( fields );
		if ( labelled ) expect( $( 'label' ).map( ( _, node ) => node.attribs.id ).get().sort() ).toEqual( [ 'small-label', 'wide-label' ] );
	} );

	it.each( [
		{ name: 'class styling', css: '.narrow{padding:1em}', merged: true },
		{ name: 'a color condition', css: '@supports (color:#fff){.narrow{padding:1em}}', merged: true },
		{ name: 'a label selector', css: 'label[for="input6"]{color:red}', merged: false },
	] )( 'preserves the labelled field across devices with $name', ( { css, merged } ) => {
		const form = ( id: string, style: string ) => document( `<form><input type="hidden" id="token"><div class="${ style }"><input class="${ style }" id="${ id }"><label class="label-${ style }" for="${ id }">Name</label></div></form>` );
		const result = reconcileDeviceDocuments( {
			desktop: form( 'input3', 'wide' ), tablet: form( 'input6', 'narrow' ),
		}, selection, href => href === '/layout.css' ? css : undefined );
		expect( result.reconciled.has( 'tablet' ) ).toBe( true );
		const $ = cheerio.load( result.body );
		const expected = merged ? [ 'input3' ] : [ 'input3', 'input6' ];
		expect( $( 'form input:not([type=hidden])' ).map( ( _, node ) => node.attribs.id ).get().sort() ).toEqual( expected );
		expect( $( 'label' ).map( ( _, node ) => node.attribs.for ).get().sort() ).toEqual( expected );
		if ( ! merged ) return;
		expect( $( 'label[for="input3"]' ).text() ).toBe( 'Name' );
		expect( $( '#input3' ).attr( 'data-blocks-engine-capture-device-class' ) ).toBe( JSON.stringify( { desktop: 'wide', tablet: 'narrow' } ) );
		expect( $( 'label' ).attr( 'data-blocks-engine-capture-device-class' ) ).toBe( JSON.stringify( { desktop: 'label-wide', tablet: 'label-narrow' } ) );
	} );

	it.each( [
		[ 'text-align:right', 'text-align: right', false ],
		[ 'text-align: right', 'text-align: left', true ],
		// An empty style attribute declares nothing, exactly like an absent one.
		[ undefined, '', false ],
		[ undefined, 'text-align: left', true ],
		// Independent declarations in another order are the same style.
		[ 'position:relative; width:83px; height:30px', 'width: 83px; height: 30px; position: relative', false ],
		[ 'position:relative; width:83px; height:30px', 'width: 84px; height: 30px; position: relative', true ],
		// A later shorthand overwrites its longhand, whatever that is called.
		[ 'margin:0; margin-top:4px', 'margin-top:4px; margin:0', true ],
		[ 'inset:0; top:4px', 'top:4px; inset:0', true ],
		[ 'all:unset; color:red', 'color:red; all:unset', true ],
	] )( 'records device inline style only when declarations differ (%s / %s)', ( desktopStyle, tabletStyle, recorded ) => {
		const list = ( style: string | undefined ) => `<ul id="menu"${ style === undefined ? '' : ` style="${ style }"` }><li id="item">Item</li></ul>`;
		const result = reconcileDeviceDocuments( { desktop: document( list( desktopStyle ) ), tablet: document( list( tabletStyle ) ) }, selection );
		expect( result.reconciled.has( 'tablet' ) ).toBe( true );
		expect( cheerio.load( result.body )( '#menu' ).attr( 'data-blocks-engine-capture-device-inline' ) !== undefined ).toBe( recorded );
	} );

	it.each( [
		[ 'reveal', 'is-visible', false ],
		[ '', 'is-visible', true ],
	] )( 'ignores capture-marked runtime state classes when comparing device classes (marked %j / %j)', ( desktopMarked, tabletMarked, recorded ) => {
		// One capture saw a scroll entrance already fired; the runtime re-adds that
		// state on every device, so it is not a per-device class difference.
		const list = ( classes: string, marked: string ) => `<ul id="menu" class="${ classes }"${ marked ? ` ${ RUNTIME_STATE_CLASSES }="${ marked }"` : '' }><li id="item">Item</li></ul>`;
		const result = reconcileDeviceDocuments( { desktop: document( list( 'menu reveal', desktopMarked ) ), tablet: document( list( 'menu is-visible', tabletMarked ) ) }, selection );
		expect( result.reconciled.has( 'tablet' ) ).toBe( true );
		expect( cheerio.load( result.body )( '#menu' ).attr( 'data-blocks-engine-capture-device-class' ) !== undefined ).toBe( recorded );
	} );

	it( 'collapses differing data scripts with a linked stylesheet, keeping the default copy', () => {
		const script = ( device: string ) => `<script id="model" type="application/json">{"device":"${ device }"}</script>`;
		const result = reconcileDeviceDocuments( { desktop: document( script( 'desktop' ) ), tablet: document( script( 'tablet' ) ) }, selection );
		expect( result.evidence.devices.tablet.outcome ).toBe( 'collapsed-identity-subset' );
		expect( result.reconciled.has( 'tablet' ) ).toBe( true );
		const $ = cheerio.load( result.body );
		expect( $( 'script' ) ).toHaveLength( 1 );
		expect( $( '#model' ).text() ).toBe( '{"device":"desktop"}' );
		expect( $( '#content' ) ).toHaveLength( 1 );
	} );

	it.each( [
		[ 'pixel-density renditions of one image', '/fill/w_578,h_324,q_85/a.png', 1 ],
		[ 'different images', '/fill/w_578,h_324,q_85/b.png', 2 ],
		[ 'different crops', '/fill/w_578,h_400,q_85/a.png', 2 ],
	] )( 'ships a form once when devices load %s beside it', ( _case, tabletSource, images ) => {
		const component = ( source: string ) => document( `<section id="component"><form><input type="text" name="q"></form><img alt="Photo" style="width:289px;height:162px" src="https://cdn.test${ source }"></section>` );
		const result = reconcileDeviceDocuments( { desktop: component( '/fill/w_289,h_162,q_85/a.png' ), tablet: component( tabletSource ) }, selection, () => 'p{margin:0}' );
		const $ = cheerio.load( result.body );
		expect( result.reconciled.has( 'tablet' ) ).toBe( true );
		expect( $( 'input[type=text]' ) ).toHaveLength( 1 );
		expect( $( 'img' ) ).toHaveLength( images );
		if ( images === 1 ) expect( $( 'img' ).attr( 'srcset' ) ).toBe( 'https://cdn.test/fill/w_289,h_162,q_85/a.png 1x, https://cdn.test/fill/w_578,h_324,q_85/a.png 2x' );
	} );

	it( 'ships only the component a device moves to another shared column twice', () => {
		const row = ( left: string, right: string ) => document( `<div id="left"><p id="question">Question</p>${ left }</div><div id="right">${ right }<img id="photo" alt="Photo"></div>` );
		const heading = '<h2 id="heading">Discover</h2>';
		const result = reconcileDeviceDocuments( { desktop: row( '', heading ), tablet: row( heading, '' ) }, selection, () => 'h2{margin:0}' );
		expect( result.evidence.devices.tablet ).toMatchObject( { outcome: 'collapsed-identity-subset', divergedComponents: 1 } );
		const $ = cheerio.load( result.body );
		expect( $( '#content, #question, #photo' ) ).toHaveLength( 3 );
		expect( $( 'h2' ).toArray().map( node => [ $( node ).parent().attr( 'id' ), $( node ).attr( 'data-blocks-engine-capture-device-only' ) ?? 'hidden:' + $( node ).attr( 'data-blocks-engine-capture-device-hide' ) ] ) )
			.toEqual( [ [ 'left', 'tablet' ], [ 'right', 'hidden:tablet' ] ] );
	} );

	/** The tree a device shows: without what it hides, and without containers that have no box there. */
	const shownOn = ( body: string, device: string ) => {
		const $ = cheerio.load( body, null, false );
		$( `[data-blocks-engine-capture-device-hide~="${ device }"],[data-blocks-engine-capture-device-only]:not([data-blocks-engine-capture-device-only="${ device }"])` ).remove();
		for ( const node of $( '*' ).toArray() as Element[] ) {
			const classes = JSON.parse( node.attribs[ 'data-blocks-engine-capture-device-class' ] ?? '{}' ), styles = JSON.parse( node.attribs[ 'data-blocks-engine-capture-device-inline' ] ?? '{}' );
			node.attribs = { ...( node.attribs.id ? { id: node.attribs.id.split( '--' )[ 0 ]! } : {} ), class: classes[ device ] ?? node.attribs.class ?? '', style: styles[ device ] ?? node.attribs.style ?? '' };
			for ( const name of [ 'class', 'style' ] ) if ( ! node.attribs[ name ] ) delete node.attribs[ name ];
		}
		for ( const node of $( '[style*="display:contents"]' ).toArray() ) $( node ).replaceWith( $( node ).contents() );
		return $;
	};

	it.each( [
		[ 'moves shared items into', '<div id="list"><div class="grid"><p id="item">Item</p></div></div>', '<div id="list"><div class="slider"><p id="item">Item</p></div></div>' ],
		[ 'adds an item to', '<div id="list"><div class="a"><p id="item">Item</p></div><div class="b"></div></div>', '<div id="list"><div class="slider"><p id="item">Item</p><p id="extra">Extra</p></div></div>' ],
		[ 'puts every item in a row of', '<div id="list"><div class="grid"><p id="bread">Bread</p><p id="cake">Cake</p></div></div>', '<div id="list"><div class="rows"><div class="row"><p id="bread">Bread</p></div><div class="row"><p id="cake">Cake</p></div></div></div>' ],
	] )( 'stores each item once when one device %s a container of its own', ( _case, desktop, tablet ) => {
		const { body } = reconcileDeviceDocuments( { desktop: document( desktop ), tablet: document( tablet ) }, selection, () => '.row{padding:1em}' );
		const texts = cheerio.load( body )( 'p' ).toArray().map( node => node.attribs.id!.split( '--' )[ 0 ] );
		expect( new Set( texts ).size ).toBe( texts.length );
		expect( shownOn( body, 'desktop' )( '#list' ).prop( 'outerHTML' ) ).toBe( desktop );
		expect( shownOn( body, 'tablet' )( '#list' ).prop( 'outerHTML' ) ).toBe( tablet );
	} );

	it.each( [
		// The extra row takes the item out of reach of the desktop's child rule.
		[ 'restates a rule the added container hides from an item', '.grid > p{margin:4px}', 1, 'margin:4px' ],
		[ 'keeps a copy per device when that rule waits for a state', '.grid > p:hover{margin:4px}', 2, undefined ],
		[ 'keeps a copy per device when that rule depends on the width', '@media (min-width:900px){.grid > p{margin:4px}}', 2, undefined ],
	] )( '%s', ( _case, css, copies, style ) => {
		const { body } = reconcileDeviceDocuments( {
			desktop: document( '<div id="list"><div class="grid"><p id="bread">Bread</p><p id="cake">Cake</p></div></div>' ),
			tablet: document( '<div id="list"><div class="rows"><div class="row"><p id="bread">Bread</p></div><div class="row"><p id="cake">Cake</p></div></div></div>' ),
		}, selection, () => css );
		expect( cheerio.load( body )( 'p[id^="bread"]' ) ).toHaveLength( copies );
		expect( shownOn( body, 'desktop' )( '#bread' ).attr( 'style' ) ).toBe( style );
		expect( shownOn( body, 'tablet' )( '#bread' ).attr( 'style' ) ).toBeUndefined();
	} );

	it.each( [
		[ 'once when only the desktop names it', ' aria-label="Posts"', '', '', '', 1 ],
		[ 'once when only the phone states the direction text runs in anyway', '', ' dir="ltr"', '', '', 1 ],
		[ 'per device when the phone turns the direction', '', ' dir="rtl"', '', '', 2 ],
		[ 'per device when the page runs the other way', '', ' dir="ltr"', ' dir="rtl"', '', 2 ],
		[ 'per device when the names differ', ' aria-label="Posts"', ' aria-label="Articles"', '', '', 2 ],
		[ 'per device when a rule waits for the name', ' aria-label="Posts"', '', '', '[aria-label] p:hover{color:red}', 2 ],
	] )( 'stores a listing %s', ( _case, desktop, tablet, page, css, copies ) => {
		const listing = ( own: string, container: string ) => document( `<div id="list"><div class="${ container }"${ own }><p id="cake">Cake</p></div></div>` ).replace( '<body', `<body${ page }` );
		const { body } = reconcileDeviceDocuments( { desktop: listing( desktop, 'wide' ), tablet: listing( tablet, 'narrow' ) }, selection, () => `p{margin:0}${ css }` );
		const $ = cheerio.load( body );
		expect( $( 'p[id^="cake"]' ) ).toHaveLength( copies );
		if ( copies === 1 ) expect( $( `[class="wide"]${ desktop || tablet ? `[${ ( desktop || tablet ).trim() }]` : '' }` ) ).toHaveLength( 1 );
	} );

	it( 'keeps a card per device when a rule naming an ancestor of the list would reach only the shared one', () => {
		// The phone's <article> becomes a <div>, which the second rule selects through <main>.
		const card = ( tag: string, container: string ) => document( `<div id="list"><${ tag } class="card ${ container }"><p id="cake">Cake</p></${ tag }></div>` );
		const { body } = reconcileDeviceDocuments( { desktop: card( 'div', 'wide' ), tablet: card( 'article', 'narrow' ) }, selection, () => '.narrow{margin:5px}main div.card{margin:0}' );
		expect( cheerio.load( body )( 'p[id^="cake"]' ) ).toHaveLength( 2 );
	} );

	it.each( [
		[ 'once when the reset states what the card has anyway', 'div{margin:0;padding:0;border:0;vertical-align:baseline;background:transparent}', '', 1 ],
		[ 'once when the card\'s own border outranks the reset', 'div{border:0}.card{border-color:red}', 'border-width:1px', 1 ],
		[ 'per device when the reset takes something from the card', '.wide,.narrow{vertical-align:middle}main div.card{vertical-align:baseline}', '', 2 ],
		[ 'per device when the reset is no initial value', 'div{vertical-align:top}', '', 2 ],
		[ 'per device when a line style is stated alone', 'div{border:0}.card{border-style:solid}', '', 2 ],
		[ 'per device when the reset is important', 'div{border:0!important}.card{border:1px solid}', '', 2 ],
		[ 'per device when a minimum width of 0 lets a flex item shrink', '#list{display:flex;width:200px}div{min-width:0}', '', 2 ],
		[ 'per device when a layer holds what the card has', '@layer c{.card{margin:30px;background:red}}div{margin:0;background:transparent}', '', 2 ],
		[ 'per device when the reset is in a layer', '@layer c{div{margin:0}}', '', 2 ],
		[ 'per device when the card states a logical side', '.card{margin-block:30px}main div.card{margin-top:0}', '', 2 ],
		[ 'per device when the reset waits for focus', 'div:focus{outline:none}', '', 2 ],
		[ 'per device when a language makes the reset stronger', '.card{margin-top:30px}div:lang(en){margin:0}', '', 2 ],
		[ 'per device when a nested rule styles the card\'s tag', 'main{& article,& div{padding:30px}}main div{padding:0}', '', 2 ],
		[ 'per device when a condition nested in the card\'s rule pads it', '.card{@media (max-width:900px){padding:20px}}#list div{padding:0}', '', 2 ],
		[ 'per device when a layer nested in the card\'s rule pads it', '.card{@layer x{padding:30px}}div{padding:0}', '', 2 ],
		[ 'per device when a sheet imports another', '@import "x.css";div{padding:0}', '', 2 ],
		[ 'per device when a rule pads the card after a click', 'details[open] .card{padding:30px}#list div{padding:0}', '', 2 ],
		[ 'per device when a class a script adds would lose to the reset', '.open{padding:30px}#list div{padding:0}', '', 2 ],
		[ 'per device when the card scrolls and can take focus', '.card{overflow:auto;height:40px}div{outline:0}', '', 2 ],
		[ 'per device when a scope pads the card', '@scope (.card){:scope{padding:30px}}main div.card{padding:0}', '', 2 ],
		[ 'per device when an animation gives the line a style', '@keyframes a{to{border-style:solid}}.card{animation:a 1s}div{border:0}', '', 2 ],
		[ 'per device when a child inherits the line', 'div{border:0}p{border:inherit;border-style:solid}', '', 2 ],
		[ 'per device when a selector\'s weight is not certain', ':-webkit-any(#content) .card{padding-block:30px}main #list div{padding-top:0}', '', 2 ],
		[ 'per device when browsers may drop part of a selector', ':is(.card,:-moz-foo){padding:30px}main div.card{padding:0}', '', 2 ],
		[ 'once when what the card gets on hover beats the reset', '.card:hover{border:3px solid red}div{border:0}', '', 1 ],
		[ 'once when the card\'s inline width decides, whatever gives the line a style', 'div{border:0}.open .card{border-style:solid}', 'border-width:1px', 1 ],
		[ 'per device when nothing decides the width of a line that may get a style', 'div{border:0}.open .card{border-style:solid}', '', 2 ],
		[ 'once when a rule for another tag would lose to the reset', 'li{padding:30px}div{padding:0}', '', 1 ],
		[ 'per device when the reset is more than a bare tag', 'div.card{padding:0}', '', 2 ],
		[ 'per device when a rule beats the reset only by naming the page', 'body *{padding-top:30px}div{padding:0}', '', 2 ],
		[ 'per device when that rule also hides another reset', 'body>main>*>*{margin:9px}div{margin:0}', '', 2 ],
		[ 'per device when the card scrolls by an old keyword', '.card{overflow:overlay;height:40px}div{outline:0}', '', 2 ],
		[ 'per device when a variable decides whether the card scrolls', '.card{overflow:var(--o);height:40px}div{outline:0}', '', 2 ],
		[ 'per device when a nested rule names the desktop\'s tag', 'main{& div{padding:30px}}div{margin:0}', '', 2 ],
		[ 'once when a nested rule is about another tag', 'main{& p{color:red}}div{padding:0}', '', 1 ],
		[ 'per device when a nested rule names the phone\'s tag', 'main{& article{color:red}}div{padding:0}', '', 2 ],
		[ 'per device when a rule for the phone\'s tag holds a nested one', 'article{&:hover{color:red}}div{padding:0}', '', 2 ],
		[ 'per device when the reset itself holds a nested rule', 'div{padding:0;&:hover{color:red}}', '', 2 ],
		[ 'per device when the phone\'s tag has a rule of its own', 'article.card{padding-top:5px}div{margin:0}', '', 2 ],
	] )( 'stores a card that is an <article> on the phone %s', ( _case, css, style, copies ) => {
		const card = ( tag: string, container: string ) => document( `<div id="list" lang="en"><${ tag } class="card ${ container }"${ style && ` style="${ style }"` }><p id="cake">Cake</p></${ tag }></div>` );
		const { body, reconciled } = reconcileDeviceDocuments( { desktop: card( 'div', 'wide' ), tablet: card( 'article', 'narrow' ) }, selection, () => css );
		// A device that is not reconciled keeps its whole document, and its own card.
		expect( cheerio.load( body )( 'p[id^="cake"]' ).length + ( reconciled.has( 'tablet' ) ? 0 : 1 ) ).toBe( copies );
	} );

	it.each( [
		[ 'one image with a true density variant', 'w_960,h_480', 'width:480px;height:240px', 1, 'https://cdn.test/a.png/v1/fill/w_480,h_240/a.png 1x, https://cdn.test/a.png/v1/fill/w_960,h_480/a.png 2x' ],
		[ 'an image per device where the smaller layout requests fewer pixels', 'w_240,h_120', 'width:120px;height:60px', 2, undefined ],
		[ 'an image per device even at a whole rendition multiple when the box changes', 'w_960,h_480', 'width:240px;height:120px', 2, undefined ],
		[ 'an image per device where the phone crops the picture', 'w_240,h_240', 'width:120px;height:120px', 2, undefined ],
	] )( 'stores %s', ( _case, size, box, images, srcset ) => {
		const component = ( container: string, file: string, style: string ) => document( `<div id="card"><div class="${ container }"><p id="cake">Cake</p><div><img alt="Cake" style="object-fit:cover;${ style }" src="https://cdn.test/a.png/v1/fill/${ file }/a.png"></div></div></div>` );
		const { body } = reconcileDeviceDocuments( { desktop: component( 'wide', 'w_480,h_240', 'width:480px;height:240px' ), tablet: component( 'narrow', size, box ) }, selection, () => 'p{margin:0}' );
		const $ = cheerio.load( body );
		expect( $( 'p[id^="cake"]' ) ).toHaveLength( 1 );
		expect( $( 'img' ) ).toHaveLength( images );
		expect( $( 'img' ).attr( 'srcset' ) ).toBe( srcset );
		const shown = shownOn( body, 'tablet' )( 'img' );
		expect( shown ).toHaveLength( 1 );
		expect( shown.attr( 'style' ) ).toBe( `object-fit:cover;${ box }` );
		if ( images === 2 ) expect( $( 'img' ).last().attr( 'src' ) ).toBe( `https://cdn.test/a.png/v1/fill/${ size }/a.png` );
	} );

	it( 'stores a list without an id once when the phone puts it in a section a button opens', () => {
		const plan = ( name: string, extras: string ) => `<li class="plan"><h3>${ name }</h3><div class="extras">${ extras }</div></li>`;
		const list = ( name: string ) => `<ul class="benefits"><li>Bread by post for ${ name }</li></ul>`;
		const section = ( name: string ) => `<div class="fold"><div id="panel-${ name }" class="panel" style="height:0;overflow:hidden">${ list( name ) }</div><p class="more"><button aria-label="expand" aria-expanded="false" aria-controls="panel-${ name }"></button></p></div>`;
		const page = ( extras: ( name: string ) => string ) => document( `<div id="plans"><ul>${ [ 'one', 'two' ].map( name => plan( name, extras( name ) ) ).join( '' ) }</ul></div>` );
		const { body } = reconcileDeviceDocuments( { desktop: page( list ), tablet: page( section ) }, selection, () => '.benefits{color:red}.fold{flex:1}' );
		const $ = cheerio.load( body );
		expect( $( '.benefits li' ).toArray().map( node => $( node ).text() ) ).toEqual( [ 'Bread by post for one', 'Bread by post for two' ] );
		expect( $( '.benefits' ).closest( '[data-blocks-engine-capture-device-only],[data-blocks-engine-capture-device-hide]' ) ).toHaveLength( 0 );
		// The button still names the section around the list, which has no box where there is no button.
		const panel = $( '#panel-one' );
		expect( panel.find( '.benefits' ) ).toHaveLength( 1 );
		expect( panel.attr( 'style' ) ).toBe( 'display:contents' );
		expect( shownOn( body, 'tablet' )( '#panel-one' ).attr( 'style' ) ).toBe( 'height:0;overflow:hidden' );
		expect( $( 'button' ).closest( '[data-blocks-engine-capture-device-only="tablet"]' ) ).toHaveLength( 2 );
	} );

	describe( 'one picture in files of each device\'s own', () => {
		const css = '<style>body{margin:0}.photo{width:100%;height:100%;display:block}.frame .photo{border-radius:9px}.frame .photo:before{content:""}</style>';
		const file = ( name: string, width: number, height: number ) => `https://cdn.test/${ name }.png/v1/fill/w_${ width },h_${ height }/${ name }.png`;
		const page = ( viewport: string, width: number, height: number, name = 'cake' ) => `<!doctype html><html><head><meta name="viewport" content="${ viewport }">${ css }</head><body><main id="content"><div class="frame" style="width:${ width }px;height:${ height }px"><img id="photo" class="photo" alt="Cake" src="${ file( name, width, height ) }" srcset="${ file( name, width, height ) } 1x, ${ file( name, 2 * width, 2 * height ) } 2x" sizes="${ width }px" width="${ width }" height="${ height }" style="object-fit:cover"></div></main></body></html>`;
		const devices = { ...selection, documents: [ 'desktop', 'phone' ] };
		const desktop = page( 'width=device-width, initial-scale=1', 332, 332 );

		for ( const [ name, width, height ] of [ [ 'the same shape', 230, 230 ], [ 'another crop', 230, 120 ] ] as const ) it.skipIf( process.env.SKIP_BROWSER_TESTS )( `stores one image and loads the file each device's own document loads: ${ name }`, async ( { browser } ) => {
			const phone = page( 'width=320, user-scalable=yes', width, height );
			const { body } = reconcileDeviceDocuments( { desktop, phone }, devices );
			const $ = cheerio.load( body );
			expect( $( 'img' ) ).toHaveLength( 1 );
			expect( $( 'img' ).attr( 'src' ) ).toBe( file( 'cake', 332, 332 ) );
			expect( $( 'picture[data-blocks-engine-capture-device-sources]' ).attr( 'style' ) ).toBe( 'display:contents' );
			const loaded = async ( html: string, viewport: { width: number; height: number }, deviceScaleFactor: number, isMobile: boolean ) => {
				const context = await browser.newContext( { viewport, deviceScaleFactor, isMobile } );
				try {
					const tab = await context.newPage();
					await tab.route( '**/*', route => route.fulfill( { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>' } ) );
					await tab.setContent( html );
					return await tab.locator( 'img' ).evaluate( ( image: HTMLImageElement ) => { const { width, height } = image.getBoundingClientRect(); return [ image.currentSrc, width, height, getComputedStyle( image ).borderRadius ]; } );
				} finally { await context.close(); }
			};
			const merged = ( source: string, device: string ) => {
				const shown = cheerio.load( source );
				shown( 'body' ).html( body );
				shown( `[data-blocks-engine-capture-device-inline]` ).each( ( _i, node ) => {
					const styles = JSON.parse( node.attribs[ 'data-blocks-engine-capture-device-inline' ]! );
					if ( device in styles ) node.attribs.style = styles[ device ];
				} );
				return shown.html();
			};
			for ( const density of [ 1, 1.5, 2, 3 ] ) {
				const phoneScreen = [ { width: 402, height: 680 }, density, true ] as const, window = [ { width: 1440, height: 900 }, density, false ] as const;
				expect( await loaded( merged( phone, 'phone' ), ...phoneScreen ) ).toEqual( await loaded( phone, ...phoneScreen ) );
				expect( await loaded( merged( desktop, 'desktop' ), ...window ) ).toEqual( await loaded( desktop, ...window ) );
			}
		} );

		const cardPage = ( viewport: string, container: string, width: number, height: number, density = 1 ) => `<!doctype html><html><head><meta name="viewport" content="${ viewport }"></head><body><main id="content"><div id="card"><div class="${ container }"><p id="text">Fresh cake</p><div><img alt="Cake" style="object-fit:cover;width:${ width }px;height:${ height }px" src="${ file( 'cake', density * width, density * height ) }"></div></div></div></main></body></html>`;
		const wideCard = cardPage( 'width=device-width', 'wide', 480, 240 );

		it.each( [
			[ 'fewer pixels for a smaller box', 120, 60, 1 ],
			[ 'the desktop\'s pixels for a smaller box', 240, 120, 2 ],
			[ 'a denser file for a smaller box', 240, 120, 4 ],
			[ 'another crop', 120, 120, 2 ],
		] )( 'offers a phone its own file when it requests %s', ( _case, width, height, density ) => {
			const { body } = reconcileDeviceDocuments( { desktop: wideCard, phone: cardPage( 'width=320', 'narrow', width, height, density ) }, devices );
			const $ = cheerio.load( body ), own = file( 'cake', density * width, density * height );
			expect( $( 'p' ) ).toHaveLength( 1 );
			expect( $( 'img' ) ).toHaveLength( 1 );
			expect( $( 'img' ).attr( 'src' ) ).toBe( file( 'cake', 480, 240 ) );
			expect( $( 'img' ).attr( 'srcset' ) ).toBeUndefined();
			if ( own !== file( 'cake', 480, 240 ) ) expect( $( 'source' ).attr( 'srcset' ) ).toBe( own );
			expect( shownOn( body, 'phone' )( 'img' ).attr( 'style' ) ).toBe( `object-fit:cover;width:${ width }px;height:${ height }px` );
		} );

		it( 'shares the text around a picture two phones each have a file of', () => {
			const { body } = reconcileDeviceDocuments( {
				desktop: wideCard, phone: cardPage( 'width=320', 'narrow', 120, 120 ), small: cardPage( 'width=360', 'tiny', 200, 100 ),
			}, { ...selection, documents: [ 'desktop', 'phone', 'small' ] } );
			const $ = cheerio.load( body );
			expect( $( 'p' ) ).toHaveLength( 1 );
			// One media condition cannot tell the two phones apart.
			expect( $( 'source' ) ).toHaveLength( 0 );
			for ( const [ device, width, height ] of [ [ 'desktop', 480, 240 ], [ 'phone', 120, 120 ], [ 'small', 200, 100 ] ] as const ) {
				const only = cheerio.load( body );
				only( `[data-blocks-engine-capture-device-hide~="${ device }"],[data-blocks-engine-capture-device-only]:not([data-blocks-engine-capture-device-only="${ device }"])` ).remove();
				expect( only( 'img' ).toArray().map( node => [ node.attribs.src, node.attribs.style ] ) ).toEqual( [ [ file( 'cake', width, height ), `object-fit:cover;width:${ width }px;height:${ height }px` ] ] );
			}
		} );

		it.each( [
			[ 'the devices show different pictures', page( 'width=320', 230, 230, 'bread' ) ],
			[ 'a desktop window can be as narrow as the phone document', page( 'width=device-width', 230, 230 ) ],
			[ 'the files give the image its size', page( 'width=320', 230, 230 ).replace( 'width:100%;height:100%', 'max-width:100%' ) ],
		] )( 'keeps an image per device where %s', ( _case, phone ) => {
			const $ = cheerio.load( reconcileDeviceDocuments( { desktop, phone }, devices ).body );
			expect( $( 'img' ) ).toHaveLength( 2 );
			expect( $( 'picture' ) ).toHaveLength( 0 );
		} );
	} );

	describe( 'content a phone holds in other containers', () => {
		const css = '.stack{display:flex}.column{width:50%}p{margin:0}#area>#pin .outer{fill:#b18637}';
		const photo = '<div id="photo"><p>Our oven</p></div>';
		const merge = ( desktop: string, phone: string, tag = 'section' ) => {
			const documents = { desktop: document( `<${ tag } id="area">${ desktop }</${ tag }>` ), tablet: document( `<${ tag } id="area">${ phone }</${ tag }>` ) };
			const { body, reconciled } = reconcileDeviceDocuments( documents, selection, () => css );
			expect( [ ...reconciled ] ).toEqual( [ 'tablet' ] );
			return body;
		};

		it.each( [ 'section', 'footer' ] )( 'is stored once when only the desktop puts a box around it, in a %s', tag => {
			const title = '<div id="title"><h2>Opening hours</h2></div>', text = '<div id="text"><p>Every day from seven</p></div>';
			const body = merge( `<div class="column"><div>${ title }${ text }</div></div>${ photo }`, `${ title }${ text }${ photo }`, tag );
			expect( [ 'h2', 'p:contains("seven")' ].map( found => cheerio.load( body )( found ).length ) ).toEqual( [ 1, 1 ] );
			expect( cheerio.load( body )( '.column' ).attr( 'data-blocks-engine-capture-device-inline' ) ).toContain( 'display:contents' );
		} );

		it.each( [
			[ 'a heading whose words a phone puts in containers', 'Fresh bread', '<span class="words"><span>Fresh bread</span></span>' ],
			[ 'a heading whose words the desktop puts in a container', '<span class="words">Fresh bread</span>', 'Fresh bread' ],
			[ 'a heading with a picture only the phone has before its words', 'Fresh bread', '<img alt="Loaf" src="https://cdn.test/loaf.png">Fresh bread' ],
		] )( 'keeps %s', ( _case, desktop, phone ) => {
			const title = ( words: string ) => `<div id="title"><a href="/bread/"><h2>${ words }</h2></a></div>`;
			const body = merge( `<div class="column"><div>${ title( desktop ) }</div></div>${ photo }`, `${ title( phone ) }${ photo }` );
			for ( const device of [ 'desktop', 'tablet' ] ) expect( shownOn( body, device )( 'h2' ).text() ).toBe( 'Fresh bread' );
			expect( shownOn( body, 'tablet' )( 'h2' ).find( 'span,img' ).length ).toBe( cheerio.load( phone )( 'span,img' ).length );
		} );

		describe( 'behind the section that holds it on the desktop', () => {
			const form = '<div id="form"><p>Write to us</p></div>', address = '<div id="address"><p>Market street 4</p></div>';
			const pages = ( more = '' ) => [ `<section id="contact"><div id="left">${ form }</div><div id="right">${ address }</div></section>${ photo }${ more }`, `<section id="contact">${ form }</section>${ address }${ photo }${ more }` ] as const;

			it( 'is stored once, and the phone keeps its own section around the form', () => {
				const body = merge( ...pages() ), phone = shownOn( body, 'tablet' );
				expect( [ 'Write to us', 'Market street 4' ].map( text => cheerio.load( body )( `p:contains("${ text }")` ).length ) ).toEqual( [ 1, 1 ] );
				expect( cheerio.load( body )( '[id="contact"]' ) ).toHaveLength( 1 );
				expect( phone( 'section:contains("Write to us")' ).last().text() ).not.toContain( 'Market street' );
				expect( shownOn( body, 'desktop' )( '#contact #right' ).text() ).toBe( 'Market street 4' );
				// A link from another page to #contact lands on the box the phone shows.
				const target = cheerio.load( body )( '[data-blocks-engine-capture-responsive-fragment="contact"]' );
				expect( [ target.length, target.text().includes( 'Write to us' ), target.text().includes( 'Market street' ) ] ).toEqual( [ 1, true, false ] );
			} );

			it( 'is stored per device when a link leads to that section', () => {
				expect( cheerio.load( merge( ...pages( '<a id="jump" href="#contact">Contact</a>' ) ) )( 'p:contains("Market street 4")' ) ).toHaveLength( 2 );
			} );
		} );

		it( 'is stored once in the order of each device', () => {
			const card = ( name: string ) => `<div id="${ name }"><p>About ${ name }</p></div>`, names = [ 'bread', 'cake', 'pie' ];
			const body = merge( `<div id="stack" class="stack">${ names.map( card ).join( '' ) }</div>`, `<div id="stack" class="stack">${ [ 'pie', 'bread', 'cake' ].map( card ).join( '' ) }</div>` );
			const $ = cheerio.load( body );
			expect( names.map( name => $( `p:contains("About ${ name }")` ).length ) ).toEqual( [ 1, 1, 1 ] );
			const order = ( name: string ) => Number( /order:(\d+)/.exec( shownOn( body, 'tablet' )( `#${ name }` ).attr( 'style' ) ?? '' )?.[ 1 ] );
			expect( [ order( 'pie' ), order( 'bread' ), order( 'cake' ) ] ).toEqual( [ 0, 1, 2 ] );
			expect( $( '#pie' ).attr( 'style' ) ?? '' ).not.toContain( 'order' );
		} );

		it( 'keeps each part of a drawing its own colour when the drawing holds a stylesheet', () => {
			// Only the tablet has the pin directly in the area, so its rule needs restating.
			const pin = '<div id="pin"><svg viewBox="0 0 9 9"><defs><style>.dot{fill:#000}</style></defs><path class="outer" d="M0 0h9v9z"></path><path class="dot" d="M3 3h3v3z"></path></svg></div>', text = '<div id="text"><p>Find us</p></div>';
			const $ = shownOn( merge( `<div class="column"><div>${ pin }${ text }</div></div>${ photo }`, `${ pin }${ text }${ photo }` ), 'tablet' );
			expect( $( '.outer' ).attr( 'style' ) ).toContain( '#b18637' );
			expect( $( '.dot' ).attr( 'style' ) ?? '' ).not.toContain( '#b18637' );
		} );
	} );

	describe( 'a card that shows its author above the title and stores him below it', () => {
		const title = '<a href="/bread/"><h2>Fresh bread</h2></a>', author = '<div class="author"><span>Anna</span></div>', text = 'Out of the oven at seven';
		const reset = 'div{margin:0;padding:0}p{margin:0;padding:0}', turned = '.turned{display:flex;flex-direction:column-reverse}';
		const merge = ( css: string, tag = 'p' ) => reconcileDeviceDocuments( {
			desktop: document( `<div id="card"><div class="turned"><div id="words" class="words">${ title }<div class="text">${ text }</div></div>${ author }</div></div>` ),
			tablet: document( `<div id="card">${ author }<div id="words" class="narrow">${ title.replace( 'Fresh bread', '<span>Fresh bread</span>' ) }<div><${ tag } class="excerpt">${ text }</${ tag }></div></div></div>` ),
		}, selection, () => css ).body;
		const copies = ( body: string ) => [ 'h2', '.author', `#card *:contains("${ text }")` ].map( found => cheerio.load( body )( found ).filter( ( _i, node ) => ! cheerio.load( node )( node ).children( 'div,p' ).length ).length );

		it( 'is stored once, in the order both devices show', () => {
			const body = merge( reset + turned ), $ = cheerio.load( body );
			expect( copies( body ) ).toEqual( [ 1, 1, 1 ] );
			expect( $( '#card' ).text() ).toMatch( /^Anna.*Fresh bread.*Out of the oven/s );
			for ( const device of [ 'desktop', 'tablet' ] ) expect( shownOn( body, device )( '#card' ).text() ).toBe( `AnnaFresh bread${ text }` );
			// The desktop still lays its children out from the bottom, title first.
			const order = ( device: string, found: string ) => /order:(\d+)/.exec( shownOn( body, device )( found ).attr( 'style' ) ?? '' )?.[ 1 ];
			expect( [ order( 'desktop', '.words' ), order( 'desktop', '.author' ) ] ).toEqual( [ '0', '1' ] );
			expect( [ order( 'tablet', '.narrow' ), order( 'tablet', '.author' ) ] ).toEqual( [ undefined, undefined ] );
		} );

		it.each( [
			[ 'shows them in the stored order', reset ],
			[ 'already orders them', `${ reset }${ turned }.author{order:-1}` ],
		] )( 'is stored per device when the desktop %s', ( _case, css ) => {
			expect( copies( merge( css ) )[ 0 ] ).toBe( 2 );
		} );

		it.each( [
			[ 'nothing when every tag has the same reset', reset, undefined ],
			[ 'the margins of a paragraph when no rule sets any', '', 'margin-top:1em;margin-bottom:1em' ],
			[ 'the rule only paragraphs have', 'p{margin:3px}', 'margin:3px' ],
		] )( 'gives the text a phone writes in a paragraph %s', ( _case, css, style ) => {
			const body = merge( css + turned );
			expect( copies( body ) ).toEqual( [ 1, 1, 1 ] );
			expect( shownOn( body, 'tablet' )( '.excerpt' ).attr( 'style' ) ).toBe( style );
			expect( shownOn( body, 'desktop' )( '.text' ).attr( 'style' ) ).toBeUndefined();
		} );

		it( 'keeps the text per device when a width decides its margin', () => {
			expect( copies( merge( `@media (min-width:900px){.excerpt{margin:9px}}${ turned }` ) )[ 2 ] ).toBe( 2 );
		} );
	} );

	describe( 'a component a phone shows at another place among its siblings', () => {
		const photo = '<div id="photo"><div id="frame"><img alt="Oven" src="https://cdn.test/oven.png"></div></div>';
		const text = '<div id="text"><h2 id="title">Visit the bakery</h2><p id="hours">Open from seven until noon</p></div>';
		const all = { ...selection, documents: [ 'desktop', 'tablet', 'phone' ] };
		const row = ( ...parts: string[] ) => document( `<section id="row">${ parts.join( '' ) }</section>` );
		const read = ( body: string, device: string ) => shownOn( body, device )( '#row' ).find( 'img,h2,p' ).toArray().map( node => node.tagName === 'img' ? 'picture' : cheerio.load( node ).text() );
		const words = [ 'Visit the bakery', 'Open from seven until noon' ];

		it.each( [
			[ 'the tablet\'s picture is the desktop\'s', photo ],
			[ 'only the tablet labels the picture', photo.replace( '<div id="photo">', '<div id="photo" class="tablet">' ) ],
		] )( 'keeps its place on every device when %s', ( _case, tablet ) => {
			const { body, reconciled } = reconcileDeviceDocuments( { desktop: row( photo, text ), tablet: row( tablet, text ), phone: row( text, photo ) }, all, () => 'p{margin:0}' );
			expect( [ ...reconciled ] ).toEqual( [ 'tablet', 'phone' ] );
			expect( [ 'desktop', 'tablet', 'phone' ].map( device => read( body, device ) ) ).toEqual( [ [ 'picture', ...words ], [ 'picture', ...words ], [ ...words, 'picture' ] ] );
			// The text is stored once, the picture once for each of its two places.
			expect( [ cheerio.load( body )( 'h2' ).length, cheerio.load( body )( 'img' ).length ] ).toEqual( [ 1, 2 ] );
		} );

		const labelled = photo.replace( '<div id="photo">', '<div id="photo" class="narrow">' );
		it.each( [
			[ 'once beside a comment', '<!-- note -->', '<!-- note -->', 1 ],
			[ 'once beside an element the phone does not show', '<p id="note">Today only</p>', '', 1 ],
			[ 'for each place around a hidden element', '<p id="note" style="display:none">Today only</p>', undefined, 2 ],
			[ 'once beside an empty element, which each device places', '<div id="note"></div>', undefined, 1 ],
			[ 'for each place around an element out of the flow', '<p id="note" style="position:absolute">Today only</p>', undefined, 2 ],
		] )( 'is stored %s', ( _case, between, phoneBetween, copies ) => {
			const documents = { desktop: row( photo, between, text ), tablet: row( photo, between, text ), phone: row( phoneBetween ?? between, labelled, text ) };
			const { body } = reconcileDeviceDocuments( documents, all, () => 'p{margin:0}' );
			expect( cheerio.load( body )( 'img' ) ).toHaveLength( copies );
			for ( const [ device, own ] of Object.entries( documents ) ) expect( read( body, device ) ).toEqual( read( own, device ) );
		} );

		it( 'is shown on every device when the component around it is merged first', () => {
			const cake = '<div id="cake"><img alt="Cake" src="https://cdn.test/cake.png"></div>', price = '<div id="price"><p>Two euros</p></div>';
			const documents = { desktop: row( price, cake ), tablet: row( cake, price ), phone: row( cake, ' ' ) };
			const { body } = reconcileDeviceDocuments( documents, all, () => 'p{margin:0}' );
			for ( const [ device, own ] of Object.entries( documents ) ) expect( read( body, device ) ).toEqual( read( own, device ) );
		} );
	} );

	const rendition = ( transform: string ) => `https://cdn.test/a.png/v1/${ transform }/a.png`;
	it.each( [
		[ 'one image when only its compression differs', 'fit/w_1920,h_1920,al_c,q_90,usm_0.66_1.00_0.01', 1 ],
		[ 'an image per device when the file has another size', 'fit/w_640,h_640,al_c,q_85', 2 ],
		[ 'an image per device when it holds another part of the picture', 'fit/w_1920,h_1920,al_t,q_90', 2 ],
	] )( 'stores %s on a tablet no media condition can offer its own file', ( _case, tablet, images ) => {
		const page = ( viewport: string, transform: string ) => document( `<div id="card"><p id="cake">Cake</p><img id="photo" alt="Cake" src="${ rendition( transform ) }" style="width:100%;height:100%;object-fit:cover"></div>` ).replace( '<head>', `<head><meta name="viewport" content="${ viewport }">` );
		const base = 'fit/w_1920,h_1920,al_c,q_85', phone = base.replace( 'q_85', 'q_80' );
		const { body } = reconcileDeviceDocuments( { desktop: page( 'width=device-width', base ), tablet: page( 'width=980', tablet ), phone: page( 'width=320', phone ) }, { ...selection, documents: [ 'desktop', 'tablet', 'phone' ] }, () => 'p{margin:0}' );
		const $ = cheerio.load( body );
		expect( $( 'img' ).toArray().map( node => node.attribs.src ).sort() ).toEqual( [ base, tablet ].slice( 0, images ).map( rendition ).sort() );
		// The phone still loads the file its own document loads.
		expect( $( 'source' ).toArray().map( node => node.attribs.srcset ) ).toEqual( [ rendition( phone ) ] );
	} );
	it( 'stores a picture column once when a phone puts it last and each device loads a file of its own', () => {
		const picture = ( quality: string ) => `<div id="picture"><img id="photo" alt="Cake" src="${ rendition( `fit/w_1920,h_1920,al_c,q_${ quality }` ) }" style="width:100%;height:100%;object-fit:cover"></div>`, words = '<div id="words"><h2>Fresh cake</h2></div>';
		const pages = { desktop: [ picture( '85' ), words ], tablet: [ picture( '90' ), words ], phone: [ words, picture( '80' ) ] };
		const documents = Object.fromEntries( Object.entries( pages ).map( ( [ device, columns ] ) => [ device, document( `<section id="row"><div id="columns" class="columns">${ columns.join( '' ) }</div></section>` ) ] ) );
		const css = `p{margin:0}.columns{display:flex}`;
		const { body, reconciled } = reconcileDeviceDocuments( documents, { ...selection, documents: [ 'desktop', 'phone', 'tablet' ] }, () => css );
		expect( [ ...reconciled ] ).toEqual( [ 'phone', 'tablet' ] );
		expect( cheerio.load( body )( 'img' ) ).toHaveLength( 1 );
		for ( const device of [ 'desktop', 'tablet', 'phone' ] ) {
			const $ = shownOn( body, device ), place = ( id: string, index: number ) => Number( /order:(\d+)/.exec( $( `#${ id }` ).attr( 'style' ) ?? '' )?.[ 1 ] ?? index );
			const stored = $( '#columns' ).children().toArray().map( ( node, index ) => [ node.attribs.id!, place( node.attribs.id!, index ) ] as const );
			expect( stored.sort( ( left, right ) => left[ 1 ] - right[ 1 ] ).map( ( [ id ] ) => id ) ).toEqual( device === 'phone' ? [ 'words', 'picture' ] : [ 'picture', 'words' ] );
		}
	} );


	it.each( [
		[ 'once when the phone stacks the two columns', {}, 1 ],
		[ 'per device when the phone\'s first column has a height of its own', { 'min-height': '200px' }, 2 ],
	] )( 'stores a heading that ends one column on a phone and opens the next on a desktop %s', ( _case, firstColumn, copies ) => {
		const rules = ( questionRow: string, photoRow: string ) => `<style>#left,#right{display:grid;grid-template-rows:auto}#question{grid-area:${ questionRow }}#photo{grid-area:${ photoRow }}</style>`;
		const page = ( css: string, left: string, right: string ) => `<html><head>${ css }</head><body><main id="content"><div id="left" data-blocks-engine-node-id="n1"><p id="question" data-blocks-engine-node-id="n2">Question</p>${ left }</div><div id="right" data-blocks-engine-node-id="n4">${ right }<p id="photo" data-blocks-engine-node-id="n5">Photo</p></div></main></body></html>`;
		const heading = '<h2 id="heading" data-blocks-engine-node-id="n3">Discover</h2>';
		const measured = ( y: number, height: number, styles: Record<string, string> = {} ) => ( { children: [], viewports: { phone: { border_box: { x: 0, y, width: 320, height }, used_styles: { display: 'block', position: 'static', ...styles } } } } );
		const grid = { display: 'grid', 'grid-template-columns': '320px' };
		const nodes = { n1: measured( 0, 80, { ...grid, ...firstColumn } ), n2: measured( 0, 50 ), n3: measured( 50, 30 ), n4: measured( 81, 100, grid ), n5: measured( 81, 100 ) };
		const { body } = reconcileDeviceDocuments( {
			desktop: page( rules( '1/1/2/2', '2/1/3/2' ), '', heading ),
			phone: page( `${ rules( '1/1/2/2', '1/1/2/2' ) }<style>#left > #heading{grid-area:2/1/3/2;left:5px}</style>`, heading, '' ),
		}, { ...selection, documents: [ 'desktop', 'phone' ] }, undefined, () => ( { nodes, viewport: 'phone' } ) as never );
		const $ = cheerio.load( body );
		expect( $( 'h2' ) ).toHaveLength( copies );
		if ( copies === 2 ) return;
		expect( $( 'h2' ).parent().attr( 'id' ) ).toBe( 'right' );
		const phone = ( id: string ) => shownOn( body, 'phone' )( `#${ id }` ).attr( 'style' );
		// The first column keeps the 30px the heading had, and the heading is
		// pulled up over it from the second, 1px below.
		expect( phone( 'left' ) ).toBe( 'padding-bottom:30px' );
		expect( phone( 'right' ) ).toBe( 'grid-template-rows:min-content auto' );
		expect( phone( 'photo' ) ).toBe( 'grid-area:2 / 1 / 3 / 2' );
		expect( phone( 'heading' ) ).toMatch( /left:5px.*grid-area:1 \/ 1 \/ 2 \/ 2;align-self:start;margin-top:-31px;margin-bottom:1px$/ );
	} );

	it( 'renders each device\'s own layout when one moves a shared item out of a box along with the wrapper around it', () => {
		const pages = {
			desktop: '<div id="column"><div><p id="title">Our shop</p></div><div id="box" class="box"><p id="city">Old town</p><div><i id="mark">*</i></div></div></div>',
			tablet: '<div id="column"><div><p id="title">Our shop</p></div><div id="box" class="box"><p id="city">Old town</p></div><div><i id="mark">*</i></div></div>',
		};
		const { body } = reconcileDeviceDocuments( { desktop: document( pages.desktop ), tablet: document( pages.tablet ) }, selection, () => 'p{margin:0}' );
		// Two boxes share the id, so only the desktop's has it.
		for ( const device of [ 'desktop', 'tablet' ] as const ) expect( shownOn( body, device )( '#column' ).prop( 'outerHTML' )!.replace( ' id="box"', '' ) ).toBe( pages[ device ].replace( ' id="box"', '' ) );
		expect( cheerio.load( body )( '#mark,[id="box"]' ) ).toHaveLength( 2 );
	} );

	it.each( [
		{
			kind: 'into a card only it has, in another section',
			desktop: '<section id="welcome"><h2 id="greeting">Fresh bread</h2><div class="cell"><a id="order" href="/order/">Order</a></div></section><section id="breads"><p id="list">Our breads</p></section>',
			tablet: '<section id="breads"><p id="list">Our breads</p><div id="card" aria-describedby="order"><p id="offer">Today only</p><a id="order" href="/order/">Order</a></div></section>',
		},
	] )( 'renders each device\'s own layout when one moves a shared item $kind', ( { desktop, tablet } ) => {
		const documents = { desktop: document( desktop ), tablet: document( tablet ) };
		const result = reconcileDeviceDocuments( documents, selection, () => 'p{margin:0}' );
		expect( [ ...result.reconciled ] ).toEqual( [ 'tablet' ] );
		expect( cheerio.load( result.body )( '#content, #intro' ) ).toHaveLength( 2 );
		const layout = ( html: string ) => {
			const $ = cheerio.load( html.replaceAll( '--data-blocks-engine-capture-tablet', '' ) );
			$( '*' ).removeAttr( 'data-blocks-engine-capture-device-hide' ).removeAttr( 'data-blocks-engine-capture-device-only' );
			$( '[class=""]' ).removeAttr( 'class' );
			return $( 'body' ).html();
		};
		for ( const device of [ 'desktop', 'tablet' ] as const ) {
			const $ = cheerio.load( result.body );
			$( `[data-blocks-engine-capture-device-hide~="${ device }"],[data-blocks-engine-capture-device-only]:not([data-blocks-engine-capture-device-only="${ device }"])` ).remove();
			expect( layout( $.html() ) ).toBe( layout( documents[ device ] ) );
			const described = $( '[aria-describedby]' ).attr( 'aria-describedby' );
			if ( described ) expect( $( `[id="${ described }"]` ) ).toHaveLength( 1 );
		}
		const ids = cheerio.load( result.body )( '[id]' ).toArray().map( node => node.attribs.id );
		expect( new Set( ids ).size ).toBe( ids.length );
	} );

	it.each( [
		[ 'hides the desktop list the phone puts in a panel', '<ul class="benefits"><li>Benefit</li></ul>', '<div class="fold"><button>Details</button><div id="panel-tablet"><ul class="benefits"><li>Benefit</li></ul></div></div>', [ 'Details', 'Benefit' ] ],
		[ 'keeps desktop content the panel does not carry', '<ul><li>Benefit</li><li>Terms</li></ul>', '<div class="fold"><div id="panel-tablet">Benefit</div></div>', [ 'Benefit', 'Benefit', 'Terms' ] ],
		[ 'keeps an element the phone renders beside its panel', '<p>Benefit</p>', '<p>Benefit</p><div class="fold"><div id="panel-tablet">Benefit</div></div>', [ 'Benefit', 'Benefit' ] ],
	] )( 'beside a device-only island, %s', ( _case, desktop, tablet, expected ) => {
		// The card's classes differ per device, so its children are never paired.
		const card = ( device: string, content: string ) => document( `<div class="card ${ device }"><h2>Plan</h2>${ content }</div>` );
		const documents = { desktop: card( 'wide', desktop ), tablet: card( 'narrow', tablet ), phone: card( 'wide', desktop ) };
		const result = reconcileDeviceDocuments( documents, { ...selection, documents: [ 'desktop', 'tablet', 'phone' ] } );
		const shown = ( device: string ) => {
			const $ = cheerio.load( result.body );
			$( `[data-blocks-engine-capture-device-hide~="${ device }"]` ).remove();
			$( '[data-blocks-engine-capture-device-only]' ).not( `[data-blocks-engine-capture-device-only="${ device }"]` ).remove();
			return $( '.card' ).find( 'li,button,p,[id^="panel"]' ).contents().toArray().flatMap( node => node.type === 'text' ? [ node.data ] : [] ).sort();
		};
		expect( [ ...result.reconciled ] ).toEqual( [ 'tablet', 'phone' ] );
		expect( shown( 'tablet' ) ).toEqual( [ ...expected ].sort() );
		for ( const device of [ 'desktop', 'phone' ] ) expect( shown( device ) ).toEqual( cheerio.load( desktop )( 'li,p' ).toArray().map( node => cheerio.load( node ).text() ).sort() );
	} );

	it.each( [
		[ 'leaves', '<div id="a"><p id="b">B</p></div><div id="c"></div><div id="d"></div>', '<div id="c"><div id="a"></div></div><div id="d"><p id="b">B</p></div>' ],
		[ 'enters', '<div id="a"></div><div id="c"></div><p id="b">B</p>', '<div id="c"><div id="a"><p id="b">B</p></div></div>' ],
		[ 'swaps with', '<div id="a"><p>A</p><div id="b"><p>B</p></div></div>', '<div id="b"><p>B</p><div id="a"><p>A</p></div></div>' ],
	] )( 'keeps both documents when a component %s another moved component', ( _case, desktop, tablet ) => {
		const result = reconcileDeviceDocuments( { desktop: document( desktop ), tablet: document( tablet ) }, selection, () => 'p{margin:0}' );
		expect( result.evidence.devices.tablet ).toEqual( { outcome: 'dual-structural', reason: 'Divergent component anchor identity or placement cannot be preserved' } );
	} );

	it.each( [ 'style', 'link', 'meta', 'noscript', 'template' ] )( 'keeps the default %s subtree without splitting a component', tag => {
		const subtree = ( device: string ) => tag === 'link' || tag === 'meta'
			? `<${ tag } id="metadata" class="${ device }">`
			: `<${ tag } id="metadata"><span id="nested" class="${ device }">${ device }</span></${ tag }>`;
		const result = reconcileDeviceDocuments( { desktop: document( subtree( 'desktop' ) ), tablet: document( subtree( 'tablet' ) ) }, selection );
		expect( result.evidence.devices.tablet.outcome ).toBe( 'collapsed-identity-subset' );
		const $ = cheerio.load( result.body );
		expect( $( '#metadata' ) ).toHaveLength( 1 );
		expect( $.html() ).not.toContain( 'class="tablet"' );
	} );

	it( 'splits a header one device lays out differently at the header, alike on every route', () => {
		// `data-part` names components only where the rest of the page keeps it unique.
		const page = ( menu: string, content: string ) => `<body><header id="top"><div class="bar" data-part="bar">${ menu }</div></header><main id="content">${ content }</main></body>`;
		const headers = [ '<p data-part="hours">Hours</p>', '<p data-part="row">Bread</p><p data-part="row">Cakes</p>' ].map( content => {
			const result = reconcileDeviceDocuments( {
				desktop: page( '<div class="row"><a id="menu">Menu</a></div>', content ),
				tablet: page( '<div class="fold"><a id="menu">Menu</a><div id="drawer">Drawer</div></div>', content ),
			}, selection, () => 'p{margin:0}' );
			expect( result.evidence.devices.tablet.outcome ).toBe( 'collapsed-identity-subset' );
			return cheerio.load( result.body )( 'header' ).toArray().map( node => cheerio.load( node )( 'body' ).html() );
		} );
		expect( headers[ 0 ] ).toHaveLength( 2 );
		expect( headers[ 0 ] ).toEqual( headers[ 1 ] );
	} );

	it( 'ships a form once when a component release between captures renames its wrapper classes', () => {
		const field = ( release: string, name: string ) => `<div class="field ${ release }Field"><div class="${ release }Box"><input id="${ name }" name="${ name }"></div></div>`;
		const form = ( release: string, rows: string[][] ) => document( `<section id="contact"><form id="order"><div>${
			rows.map( names => `<div class="row">${ names.map( name => field( release, name ) ).join( '' ) }</div>` ).join( '' ) }</div><button>Send</button></form></section>` );
		const rows = [ [ 'first', 'last' ], [ 'email' ] ];
		const result = reconcileDeviceDocuments( { desktop: form( 'a1', rows ), tablet: form( 'b2', rows ), phone: form( 'b2', [ [ 'first' ], [ 'last' ], [ 'email' ] ] ) },
			{ ...selection, documents: [ 'desktop', 'tablet', 'phone' ] }, () => '.row{display:grid}' );
		const $ = cheerio.load( result.body );
		expect( $( 'form' ) ).toHaveLength( 1 );
		expect( $( 'form input' ).toArray().map( node => node.attribs.id ) ).toEqual( [ 'first', 'last', 'email' ] );
		// Each device still selects the classes its own stylesheet styles.
		expect( JSON.parse( $( '#last' ).parent().attr( 'data-blocks-engine-capture-device-class' )! ) ).toEqual( { desktop: 'a1Box', tablet: 'b2Box', phone: 'b2Box' } );
	} );

	it( 'collapses a component one device wraps in a device-only identified layer', () => {
		const card = '<section id="card"><p id="card-text">Card</p></section>';
		const result = reconcileDeviceDocuments( { desktop: document( `<div id="transition">${ card }</div>` ), tablet: document( card ) }, selection );
		expect( result.evidence.devices.tablet ).toMatchObject( { outcome: 'collapsed-identity-subset', divergedComponents: 0 } );
		const $ = cheerio.load( result.body );
		expect( $( '#transition > #card' ) ).toHaveLength( 1 );
		expect( $( '[id^="card--"]' ) ).toHaveLength( 0 );
	} );

	it.each( [
		[ 'one wrapper', '<div class="card"><h2 class="title">Plans</h2></div>', '<div class="card card--compact"><h2 class="title title--compact">Plans</h2></div>', [ 'card card--compact', 'title title--compact' ], undefined ],
		// Which default element each of two stands in for is a guess.
		[ 'two elements without a counterpart', '<div class="card">Plans</div><div class="notice">Terms</div>', '<div class="list">Plans</div><p class="note">Terms</p>', [], 2 ],
	] as const )( 'pairs id-less elements that differ in class by position, or reports them: %s', ( _name, desktop, tablet, projected, unpairedElements ) => {
		const result = reconcileDeviceDocuments( { desktop: document( desktop ), tablet: document( tablet ) }, selection, () => '.card--compact{padding:1em}' );
		const classes = cheerio.load( result.body )( '[data-blocks-engine-capture-device-class]' ).toArray().map( node => JSON.parse( node.attribs[ 'data-blocks-engine-capture-device-class' ]! ).tablet );
		expect( classes ).toEqual( projected );
		expect( result.evidence.devices.tablet.unpairedElements ).toBe( unpairedElements );
	} );

	it.each( [
		[ 'a gallery laid out by another component', '<div><div class="slider"><img src="a.jpg"></div></div><p>After</p>', '<div class="column"><button>Play</button><img src="a.jpg"></div><p>After</p>' ],
		// Position would put the notice's classes on the card.
		[ 'classes that trade places', '<div class="card">Plans</div><div class="notice">Terms</div>', '<div class="notice">Terms</div><div class="card" style="padding:1em">Plans</div>' ],
	] )( 'keeps the element each device renders in place of the other: %s', ( _name, desktop, tablet ) => {
		const page = ( content: string ) => document( `<section id="work">${ content }</section>` );
		const result = reconcileDeviceDocuments( { desktop: page( desktop ), tablet: page( tablet ) }, selection, () => '' );
		expect( result.evidence.devices.tablet ).toMatchObject( { outcome: 'collapsed-identity-subset' } );
		expect( result.evidence.devices.tablet.unpairedElements ).toBeUndefined();
		for ( const [ device, source ] of [ [ 'desktop', desktop ], [ 'tablet', tablet ] ] ) {
			const $ = cheerio.load( result.body );
			$( `[data-blocks-engine-capture-device-hide~="${ device }"],[data-blocks-engine-capture-device-only]:not([data-blocks-engine-capture-device-only="${ device }"])` ).remove();
			$( '*' ).removeAttr( 'data-blocks-engine-capture-device-hide' ).removeAttr( 'data-blocks-engine-capture-device-only' );
			expect( $( '#work' ).html() ).toBe( source );
		}
	} );

	it.each( [
		[ 'is not shipped', 'Colour', '<select aria-labelledby="caption"><option>Red</option></select><span class="arrow"></span>', undefined ],
		[ 'is missing', 'Colour', '<span class="arrow"></span>', 'tablet' ],
		[ 'belongs to another field', 'Finish', '<select aria-labelledby="caption"><option>Matt</option></select><span class="arrow"></span>', 'tablet' ],
	] )( 'keeps a scripted dropdown on a device whose own select for the field is not shipped: select %s', ( _name, caption, control, hidden ) => {
		const page = ( label: string, content: string ) => document( `<form id="order"><div><div id="caption">${ label }</div><div class="field"><div>${ content }</div></div></div></form>` );
		const result = reconcileDeviceDocuments( {
			desktop: page( 'Colour', '<div class="popover"><button type="button" id="drop" role="combobox" aria-labelledby="caption">Choose</button></div>' ),
			tablet: page( caption, control ),
		}, selection, () => '' );
		const $ = cheerio.load( result.body );
		expect( result.evidence.devices.tablet.outcome ).toBe( 'collapsed-identity-subset' );
		expect( $( 'select' ) ).toHaveLength( 0 );
		expect( $( '#drop' ).attr( 'data-blocks-engine-capture-device-hide' ) ).toBe( hidden );
	} );

	it( 'keeps each device\'s anchor landing as its own copy of the fragment target', () => {
		const marker = '<span id="story" data-blocks-engine-capture-anchor-target="story" data-blocks-engine-capture-anchor-source-id="SECTION" aria-hidden="true"></span>';
		const sections = ( landing: string ) => [ 'first', 'second' ].map( id => `<section id="${ id }">${ id === landing ? marker.replace( 'SECTION', id ) : '' }<p id="${ id }-text">${ id }</p></section>` ).join( '' );
		const result = reconcileDeviceDocuments( { desktop: document( sections( 'first' ) ), tablet: document( sections( 'second' ) ) }, selection );
		expect( result.reconciled.has( 'tablet' ) ).toBe( true );
		const $ = cheerio.load( result.body );
		expect( $( '#first > #story' ).attr( 'data-blocks-engine-capture-device-hide' ) ).toBe( 'tablet' );
		expect( $( '#second > #story--data-blocks-engine-capture-tablet' ).attr( 'data-blocks-engine-capture-device-only' ) ).toBe( 'tablet' );
		expect( $( '[data-blocks-engine-capture-responsive-fragment="story"]' ) ).toHaveLength( 2 );
	} );

	it( 'updates both copies of a repeated node stamp without treating an absent stamp as a match', () => {
		const stamp = 'data-blocks-engine-capture-reconcile-node';
		const inline = 'data-blocks-engine-capture-device-inline';
		const marker = ( fragment: string, section: string, id: number ) => `<span id="${ fragment }" data-blocks-engine-capture-anchor-target="${ fragment }" data-blocks-engine-capture-anchor-source-id="${ section }" ${ stamp }="${ id }"${ id === 6 ? ` ${ inline }='{"tablet":"display:none"}'` : '' }></span>`;
		const page = ( key: string ) => document( `<section id="first">${ key === 'desktop' ? marker( 'story', 'first', 0 ) + marker( 'other', 'first', 0 ) : '' }</section><section id="second">${ key === 'tablet' ? marker( 'story', 'second', 6 ) + marker( 'other', 'second', 999 ) : '' }<p id="text" ${ inline }='{"${ key }":"color:red"}'>Text</p></section>` );
		const result = reconcileDeviceDocuments( { desktop: page( 'desktop' ), tablet: page( 'tablet' ) }, selection );
		expect( [ ...result.reconciled ] ).toEqual( [ 'tablet' ] );
		const $ = cheerio.load( result.body );
		expect( $( '#second' ).children().toArray().map( node => [ node.attribs.id, node.attribs[ inline ] ] ) ).toEqual( [
			[ 'other--data-blocks-engine-capture-tablet', undefined ],
			[ 'story--data-blocks-engine-capture-tablet', '{"tablet":"display:none","desktop":"color:red"}' ],
			[ 'text', '{"tablet":"display:none","desktop":"color:red"}' ],
		] );
	} );

	it.each( [ [ 'desktop' ], [ 'tablet' ], [ 'phone' ] ] )( 'gives a device that missed a landing (%s) the marker and link target the others saw', missed => {
		const page = ( device: string ) => document( `<a id="more" ${ device === missed ? 'href="/services" data-blocks-engine-capture-anchor-unresolved="runtime trigger click failed"' : 'href="/services#story"' } data-blocks-engine-capture-anchor-fragment="story">More</a><section id="tale">${
			device === missed ? '' : '<span id="story" data-blocks-engine-capture-anchor-target="story" data-blocks-engine-capture-anchor-source-id="tale" aria-hidden="true"></span>' }<p id="text">Tale</p></section>` );
		const documents = [ 'desktop', 'tablet', 'phone' ];
		const result = reconcileDeviceDocuments( Object.fromEntries( documents.map( device => [ device, page( device ) ] ) ), { ...selection, documents } );
		const $ = cheerio.load( result.body );
		expect( $( '[data-blocks-engine-capture-anchor-target]' ) ).toHaveLength( 1 );
		expect( $( '#tale > #story' ).attr( 'data-blocks-engine-capture-device-hide' ) ).toBeUndefined();
		expect( $( '#tale > #story' ).attr( 'data-blocks-engine-capture-device-only' ) ).toBeUndefined();
		expect( $( 'a' ).toArray().map( link => [ link.attribs.href, link.attribs[ 'data-blocks-engine-capture-anchor-unresolved' ] ] ) ).toEqual( [ [ '/services#story', undefined ] ] );
	} );

	it( 'leaves a missed landing alone where its section is absent or the name is taken', () => {
		const marker = '<span id="story" data-blocks-engine-capture-anchor-target="story" data-blocks-engine-capture-anchor-source-id="tale" aria-hidden="true"></span>';
		for ( const own of [ '<section id="other"><p id="text">Tale</p></section>', '<section id="tale"><h2 id="story">Story</h2><p id="text">Tale</p></section>' ] ) {
			const result = reconcileDeviceDocuments( { desktop: document( own ), tablet: document( `<section id="tale">${ marker }<p id="text">Tale</p></section>` ) }, selection );
			const $ = cheerio.load( result.body );
			expect( $( '[data-blocks-engine-capture-anchor-target]' ).toArray().every( node => $( node ).closest( '[data-blocks-engine-capture-device-only="tablet"]' ).length === 1 ) ).toBe( true );
		}
	} );

	it( 'reconciles split chrome when its captured fragment lands in shared content on another device', () => {
		const marker = ( section: string ) => `<span id="hours" data-blocks-engine-capture-anchor-target="hours" data-blocks-engine-capture-anchor-source-id="${ section }" aria-hidden="true"></span>`;
		const page = ( compact: boolean ) => `<body><header id="top"><section id="banner">${ compact ? '' : marker( 'banner' ) }<div class="${ compact ? 'drawer' : 'bar' }"><a id="hours-link" href="#hours">Hours</a>${ compact ? '<button id="close">Close</button>' : '' }</div></section></header><main id="content"><section id="details">${ compact ? marker( 'details' ) : '' }<p id="opening">Opening times</p></section></main></body>`;
		const result = reconcileDeviceDocuments( { desktop: page( false ), tablet: page( true ) }, selection );
		expect( result.evidence.devices.tablet ).toMatchObject( { outcome: 'collapsed-identity-subset', divergedComponents: 1 } );
		for ( const [ device, landing ] of [ [ 'desktop', 'banner' ], [ 'tablet', 'details' ] ] ) {
			const $ = cheerio.load( result.body );
			$( `[data-blocks-engine-capture-device-hide~="${ device }"],[data-blocks-engine-capture-device-only]:not([data-blocks-engine-capture-device-only="${ device }"])` ).remove();
			const target = $( '[data-blocks-engine-capture-responsive-fragment="hours"]' );
			expect( target ).toHaveLength( 1 );
			expect( target.parent().attr( 'id' ) ).toBe( landing );
			expect( $( 'header a' ).attr( 'href' ) ).toBe( '#hours' );
		}
	} );

	it.each( [
		[ 'an uncaptured', undefined, false ],
		[ 'a class-only', '.left{float:left}', true ],
		[ 'an id-selecting', '.right #card{color:red}', false ],
		[ 'an exact id attribute', '[id="card"]{color:red}', false ],
		[ 'an id prefix attribute', '[id^="ca"]{color:red}', false ],
		[ 'an importing', '@import "more.css";', false ],
	] )( 're-parented components collapse with %s linked stylesheet only when it cannot select the renamed copy', ( _label, css, collapsed ) => {
		const result = reconcileDeviceDocuments( {
			desktop: document( '<ul class="left"><li><section id="card">Card</section></li></ul><ol class="right"></ol>' ),
			tablet: document( '<ul class="left"></ul><ol class="right"><li><section id="card">Card</section></li></ol>' ),
		}, selection, href => href === '/layout.css' ? css : undefined );
		expect( result.reconciled.has( 'tablet' ) ).toBe( collapsed );
		if ( collapsed ) expect( cheerio.load( result.body )( '#card--data-blocks-engine-capture-tablet' ) ).toHaveLength( 1 );
		else expect( result.evidence.devices.tablet ).toMatchObject( { outcome: 'dual-structural', reason: expect.stringContaining( 'linked stylesheet' ) } );
	} );
} );

describe( 'device entrance reconciliation', () => {
	it( 'unions startup evidence on matched nodes without duplicating contexts', () => {
		const desktop = state( 1440, 900 ), tablet = state( 980, 1148 );
		tablet.startupContexts.push( ...desktop.startupContexts );
		const result = reconcileDeviceDocuments( { desktop: documentWithEntrance( desktop ), tablet: documentWithEntrance( tablet ) }, selection );
		expect( result.reconciled.has( 'tablet' ) ).toBe( true );
		const $ = cheerio.load( result.body );
		expect( JSON.parse( $( '#entrance' ).attr( ENTRANCE )! ).startupContexts ).toEqual( [ ...desktop.startupContexts, tablet.startupContexts[ 0 ] ] );
	} );

	for ( const difference of [ 'attributes', 'threshold', 'rootMargin', 'cssAnimations', 'repeat', 'conflicting-context' ] ) it( `ships only the entrance once per device for ${ difference } evidence`, () => {
		const desktop = state( 1440, 900 ), tablet = state( 980, 1148 );
		if ( difference === 'attributes' ) tablet.attributes[ 'data-active' ].before = 'pending';
		if ( difference === 'threshold' ) tablet.threshold = [ 0.5 ];
		if ( difference === 'rootMargin' ) tablet.rootMargin = '10px';
		if ( difference === 'cssAnimations' ) tablet.cssAnimations[ 0 ].name = 'other';
		if ( difference === 'repeat' ) tablet.repeat = true;
		if ( difference === 'conflicting-context' ) tablet.startupContexts = [ { width: 1440, height: 900, started: true } ];
		const result = reconcileDeviceDocuments( { desktop: documentWithEntrance( desktop ), tablet: documentWithEntrance( tablet ) }, selection );
		expect( result.evidence.devices.tablet ).toMatchObject( { outcome: 'collapsed-identity-subset', divergedComponents: 1 } );
		const $ = cheerio.load( result.body );
		expect( $( 'main' ) ).toHaveLength( 1 );
		const entrances = $( `[${ ENTRANCE }]` ).toArray().map( node => JSON.parse( node.attribs[ ENTRANCE ] ) );
		expect( entrances ).toHaveLength( 2 );
		for ( const source of [ desktop, tablet ] ) expect( entrances ).toContainEqual( expect.objectContaining( source ) );
	} );

	it( 'stores a component once whose entrance the devices start within its first quarter', () => {
		const at = ( share: number, width: number, height: number ) => ( { ...state( width, height ), threshold: [ share ] } );
		const merge = ( share: number ) => cheerio.load( reconcileDeviceDocuments( { desktop: documentWithEntrance( at( 0.15, 1440, 900 ) ), tablet: documentWithEntrance( at( share, 980, 1148 ) ) }, selection ).body )( `[${ ENTRANCE }]` ).toArray().map( node => JSON.parse( node.attribs[ ENTRANCE ] ) );
		const [ shared, ...copies ] = merge( 0.01 );
		expect( copies ).toHaveLength( 0 );
		expect( shared ).toMatchObject( { threshold: [ 0.01 ], startupContexts: [ { width: 1440 }, { width: 980 } ] } );
		expect( merge( 0.4 ) ).toHaveLength( 2 );
	} );

	it( 'retains a separate device for invalid entrance evidence', () => {
		const desktop = state( 1440, 900 );
		const result = reconcileDeviceDocuments( { desktop: documentWithEntrance( desktop ), tablet: documentWithEntrance( null ) }, selection );
		expect( result.evidence.devices.tablet ).toMatchObject( { outcome: 'dual-structural', reason: expect.stringContaining( 'Viewport entrance evidence' ) } );
		expect( JSON.parse( cheerio.load( result.body )( '#entrance' ).attr( ENTRANCE )! ) ).toEqual( desktop );
	} );

	it( 'keeps one entrance whose devices differ only in the distance each canvas measured', () => {
		const measured = ( width: number, height: number, left: string ) => {
			const entrance = state( width, height );
			const frames = entrance.cssAnimations[ 0 ].frames;
			frames[ 0 ] = { ...frames[ 0 ], transform: `translateX(-${ left })` };
			const style = `--slide-left: ${ left };`;
			const $ = cheerio.load( documentWithEntrance( { ...entrance, customProperties: [ '--slide-left' ],
				attributes: { ...entrance.attributes, style: { before: style, after: style } } } ) );
			$( '#entrance' ).attr( 'style', style );
			return $.html();
		};
		const result = reconcileDeviceDocuments( { desktop: measured( 1440, 900, '612.5px' ), tablet: measured( 980, 1148, '381.25px' ) }, selection );
		expect( result.evidence.devices.tablet ).toMatchObject( { outcome: 'collapsed-identity-subset', divergedComponents: 0 } );
		const $ = cheerio.load( result.body );
		expect( $( `[${ ENTRANCE }]` ) ).toHaveLength( 1 );
		// A replayed style pose would put the desktop distance on the tablet.
		expect( JSON.parse( $( '#entrance' ).attr( ENTRANCE )! ).attributes ).toEqual( state( 1440, 900 ).attributes );
		expect( `${ result.body }${ JSON.stringify( result ) }` ).toContain( '381.25px' );
	} );

	it( 'keeps the order and the spacer each device lays its flowing siblings out with', () => {
		const page = ( css: string, content: string ) => `<html><head><style>#badge,#seal{position:absolute}${ css }</style></head><body><main id="content">${ content }</main></body></html>`;
		const picture = '<div id="picture"><i></i></div>', copy = '<div id="copy">Bread baked every morning</div>', badge = '<b id="badge">New</b>', seal = '<b id="seal">Best</b>';
		const result = reconcileDeviceDocuments( {
			desktop: page( '', picture + copy + badge + seal ),
			phone: page( '[data-gap="end"]{height:68px}', copy + picture + seal + badge + '<div data-gap="end"></div>' ),
		}, { ...selection, documents: [ 'desktop', 'phone' ] } );
		expect( result.evidence.devices.phone ).toMatchObject( { outcome: 'collapsed-identity-subset', divergedComponents: 1 } );
		const $ = cheerio.load( result.body );
		const shown = ( device: string ) => $( '#content' ).children().toArray()
			.filter( node => ( node.attribs[ 'data-blocks-engine-capture-device-only' ] ?? device ) === device && ! ( node.attribs[ 'data-blocks-engine-capture-device-hide' ] ?? '' ).split( ' ' ).includes( device ) )
			.map( node => node.attribs.id?.split( '--' )[ 0 ] ?? node.attribs[ 'data-gap' ] );
		expect( shown( 'desktop' ) ).toEqual( [ 'picture', 'copy', 'badge', 'seal' ] );
		// Placed siblings keep one copy; only the flowing order and the spacer are per device.
		expect( shown( 'phone' ).filter( id => id !== 'badge' && id !== 'seal' ) ).toEqual( [ 'copy', 'picture', 'end' ] );
	} );

	it( 'keeps each regenerated field under its own label and stores a device-sized button once', () => {
		const page = ( load: string, cover: string, country: string ) => `<html><head><style>[id^=oldHint-]{color:red}.play{width:50px}.cover--small .play{width:30px}</style></head><body><main id="content"><form id="order">${
			[ 'Street', 'Town' ].map( name => `<div><div><label for="${ name }-${ load }">${ name }</label></div><div><span><input id="${ name }-${ load }" type="text"></span></div></div>` ).join( '' )
		}<span>${ country }</span></form><div id="film" class="${ cover }"><button class="play">Play</button></div></main></body></html>`;
		const result = reconcileDeviceDocuments( {
			desktop: page( 'a1', 'cover', '<span class="popup" style="display:flex"><button type="button">Country</button><div><input id="search-a1" type="search"></div></span>' ),
			phone: page( 'b2', 'cover cover--small', '<button type="button">Country</button>' ),
		}, { ...selection, documents: [ 'desktop', 'phone' ] } );
		expect( result.evidence.devices.phone ).toMatchObject( { outcome: 'collapsed-identity-subset' } );
		const $ = cheerio.load( result.body );
		expect( $( '#order input[type=text]' ).toArray().map( input => $( `label[for="${ input.attribs.id }"]` ).text() ) ).toEqual( [ 'Street', 'Town' ] );
		// The phone has no popup around its one button, so the wrapper has no box there.
		expect( $( '#order button' ) ).toHaveLength( 1 );
		expect( JSON.parse( $( '.popup' ).attr( 'data-blocks-engine-capture-device-inline' )! ).phone ).toContain( 'display:contents' );
		// The phone's class on the box around it still sizes the one button there.
		expect( $( '[id^="film"]' ) ).toHaveLength( 1 );
		expect( JSON.parse( $( '#film' ).attr( 'data-blocks-engine-capture-device-class' )! ) ).toEqual( { desktop: 'cover', phone: 'cover cover--small' } );
	} );

	it.each( [ [ 'hidden', 0, 1 ], [ 'visible', 1, 2 ] ] )( 'ships a %s still beside its video %#', ( _name, opacity, stills ) => {
		const page = ( width: number ) => `<html><head></head><body><main id="content"><div id="player"><video id="film" src="/bread.mp4"></video><img id="still" src="/still-${ width }.avif" srcset="/still-${ width }.avif 1x, /still-${ width * 2 }.avif 2x" sizes="${ width }px" width="${ width }" height="${ width * 2 }" style="width: 100%; height: 100%; opacity: ${ opacity };"></div></main></body></html>`;
		const result = reconcileDeviceDocuments( { desktop: page( 250 ), phone: page( 280 ) }, { ...selection, documents: [ 'desktop', 'phone' ] } );
		const $ = cheerio.load( result.body );
		expect( $( 'video' ) ).toHaveLength( 1 );
		// Two stills beside one video read as a gallery; one nobody sees needs one element.
		expect( $( '#player img' ) ).toHaveLength( stills );
		// Each device still finds the file it requested for its own pixel ratio.
		if ( stills === 1 ) expect( $( '#still' ).attr( 'srcset' ) ).toBe( '/still-250.avif 1x, /still-560.avif 2x' );
	} );

	it( 'collapses devices whose text holds a letter that lowercases to two code units', () => {
		const page = '<!doctype html><html><head><title>İ</title></head><body><main id="content"><p id="intro">İstanbul bakery</p><script>1</script></main></body></html>';
		const result = reconcileDeviceDocuments( { desktop: page, tablet: page }, selection );
		expect( result.evidence.devices.tablet ).toMatchObject( { outcome: 'collapsed-identity-subset' } );
	} );

	it.each( [
		[ 'desktop and tablet', [ 'desktop', 'tablet' ], [ 'desktop', 'tablet' ] ],
		[ 'only the phone', [ 'phone' ], [ 'phone' ] ],
		[ 'every device', [ 'desktop', 'tablet', 'phone' ], undefined ],
	] )( 'collapses an entrance the source plays on %s, scoped to those devices', ( _label, playing, devices ) => {
		const settled = '<body><main id="content"><section id="entrance" data-active="true">Entrance</section></main></body>';
		const keys = [ 'desktop', 'tablet', 'phone' ];
		const documents = Object.fromEntries( keys.map( key => [ key, playing.includes( key ) ? documentWithEntrance( state( 1440, 900 ) ) : settled ] ) );
		const result = reconcileDeviceDocuments( documents, { ...selection, documents: keys } );
		expect( [ ...result.reconciled ] ).toEqual( [ 'tablet', 'phone' ] );
		const $ = cheerio.load( result.body );
		expect( $( '[id^="entrance"]' ) ).toHaveLength( 1 );
		expect( JSON.parse( $( '#entrance' ).attr( ENTRANCE )! ).devices ).toEqual( devices );
	} );

	it( 'does not let a later device overwrite an earlier device startup observation', () => {
		const desktop = state( 1440, 900 ), tablet = state( 980, 1148 ), phone = state( 980, 1148 );
		phone.startupContexts[ 0 ].started = true;
		const result = reconcileDeviceDocuments( { desktop: documentWithEntrance( desktop ), tablet: documentWithEntrance( tablet ), phone: documentWithEntrance( phone ) }, { ...selection, documents: [ 'desktop', 'tablet', 'phone' ] } );
		expect( [ ...result.reconciled ] ).toEqual( [ 'tablet' ] );
		expect( result.evidence.devices.phone.outcome ).toBe( 'dual-structural' );
	} );

	it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'replays the collapsed entrance at both captured device identities and sizes without loss', async ({ newContext }) => {

		{
			const profiles = [ { viewport: { width: 1440, height: 900 } }, { ...devices[ 'iPad (gen 7)' ], viewport: { width: 768, height: 900 } } ];
			const contexts = [];
			const captures: Record<string, string> = {};
			for ( const [ index, profile ] of profiles.entries() ) {
				const context = await newContext( profile );
				contexts.push( context );
				const page = await context.newPage();
				await page.setContent( `<!doctype html><html><head>${ styles }</head><body><section id="entrance">Entrance</section></body></html>` );
				const size = await page.evaluate( () => ( { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight } ) );
				const evidence = state( size.width, size.height );
				evidence.cssAnimations = await page.locator( '#entrance' ).evaluate( element => element.getAnimations().map( animation => ( {
					name: ( animation as CSSAnimation ).animationName, timing: animation.effect!.getTiming(), frames: ( animation.effect as KeyframeEffect ).getKeyframes(),
				} ) ) );
				captures[ index ? 'tablet' : 'desktop' ] = documentWithEntrance( evidence );
			}
			const result = reconcileDeviceDocuments( captures, selection );
			expect( result.reconciled.has( 'tablet' ) ).toBe( true );
			const html = withViewportEntrances( `<!doctype html><html><head>${ styles }</head><body>${ result.body }</body></html>` );
			for ( const context of contexts ) {
				const page = await context.newPage();
				await page.setContent( html );
				expect( await page.locator( '#entrance' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) ).toBeNull();
				await page.locator( '#entrance' ).scrollIntoViewIfNeeded();
				await page.waitForFunction( () => document.getElementById( 'entrance' )?.getAttribute( 'data-active' ) === 'true' );
				expect( await page.locator( '#entrance' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) ).toBeNull();
			}
		}
	}, 15_000 );
} );
