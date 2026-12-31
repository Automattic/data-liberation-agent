import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import { devices } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../test/browser.js';
import { reconcileDeviceDocuments } from './device-reconciliation.js';
import { assembleDeviceDocuments, installDeviceSelection, type DeviceDocumentSelection } from './document-selection.js';
import { RUNTIME_STATE_CLASSES } from './screenshot/initial-document.js';
import { VIEWPORT_ENTRANCE_ATTRIBUTE as ENTRANCE, withViewportEntrances } from './viewport-entrances.js';

const selection: DeviceDocumentSelection = {
	kind: 'device', id: 'fixture', defaultDocument: 'desktop', documents: [ 'desktop', 'tablet' ],
	rules: [ { userAgent: 'iPad', document: 'tablet' } ], evidence: 'Observed request identities',
};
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
	] )( 'ships a form once per distinct component when devices load %s beside it', ( _case, tabletSource, forms ) => {
		const component = ( source: string ) => document( `<section id="component"><form><input type="text" name="q"></form><img alt="Photo" style="width:289px;height:162px" src="https://cdn.test${ source }"></section>` );
		const result = reconcileDeviceDocuments( { desktop: component( '/fill/w_289,h_162,q_85/a.png' ), tablet: component( tabletSource ) }, selection, () => 'p{margin:0}' );
		const $ = cheerio.load( result.body );
		expect( result.reconciled.has( 'tablet' ) ).toBe( true );
		expect( $( 'input[type=text]' ) ).toHaveLength( forms );
		if ( forms === 1 ) expect( $( 'img' ).attr( 'srcset' ) ).toBe( 'https://cdn.test/fill/w_289,h_162,q_85/a.png 1x, https://cdn.test/fill/w_578,h_324,q_85/a.png 2x' );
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

	it.each( [
		[ 'moves shared items into', '<div id="list"><div class="grid"><p id="item">Item</p></div></div>', '<div id="list"><div class="slider"><p id="item">Item</p></div></div>' ],
		[ 'adds an item to', '<div id="list"><div class="a"><p id="item">Item</p></div><div class="b"></div></div>', '<div id="list"><div class="slider"><p id="item">Item</p><p id="extra">Extra</p></div></div>' ],
	] )( 'ships only the component around a container one device %s twice', ( _case, desktop, tablet ) => {
		const result = reconcileDeviceDocuments( { desktop: document( desktop ), tablet: document( tablet ) }, selection, () => 'p{margin:0}' );
		const $ = cheerio.load( result.body );
		expect( $( '#content, #intro' ) ).toHaveLength( 2 );
		expect( $( '#content' ).children( 'div' ).toArray().map( node => [ $( node ).attr( 'data-blocks-engine-capture-device-only' ) ?? 'hidden:' + $( node ).attr( 'data-blocks-engine-capture-device-hide' ), $( node ).html()?.includes( 'slider' ) ] ).sort() )
			.toEqual( [ [ 'hidden:tablet', false ], [ 'tablet', true ] ] );
	} );

	it.each( [
		{
			kind: 'into a card only it has, in another section',
			desktop: '<section id="welcome"><h2 id="greeting">Fresh bread</h2><div class="cell"><a id="order" href="/order/">Order</a></div></section><section id="breads"><p id="list">Our breads</p></section>',
			tablet: '<section id="breads"><p id="list">Our breads</p><div id="card" aria-describedby="order"><p id="offer">Today only</p><a id="order" href="/order/">Order</a></div></section>',
		},
		{
			// Left in the box, the item's own wrapper would hold open the space the item had.
			kind: 'out of a box along with the wrapper around it',
			desktop: '<div id="column"><div><p id="title">Our shop</p></div><div id="box" class="box"><p id="city">Old town</p><div><i id="mark">*</i></div></div></div>',
			tablet: '<div id="column"><div><p id="title">Our shop</p></div><div id="box" class="box"><p id="city">Old town</p></div><div><i id="mark">*</i></div></div>',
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
			desktop: document( '<div class="left"><section id="card">Card</section></div><div class="right"></div>' ),
			tablet: document( '<div class="left"></div><div class="right"><section id="card">Card</section></div>' ),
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

	it( 'keeps each regenerated field under its own label and a device-sized button once per device', () => {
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
		// A reader sizing the shared button from the markup would use the default's width.
		expect( $( '[id^="film"]' ).toArray().map( film => film.attribs.class ).sort() ).toEqual( [ 'cover', 'cover cover--small' ] );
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

const prefix = 'data-blocks-engine-capture-';

function resolveBody( body: string, key?: string, ignored: string[] = [] ) {
	const $ = cheerio.load( `<body>${ body }</body>` );
	if ( key ) {
		$( `[${ prefix }device-hide~="${ key }"],[${ prefix }device-only]:not([${ prefix }device-only="${ key }"])` ).remove();
	}
	$( 'body *' ).each( ( _, node ) => {
		const attrs = node.attribs;
		if ( key ) {
			for ( const [ marker, name ] of [ [ 'class', 'class' ], [ 'inline', 'style' ] ] as const ) {
				const values = JSON.parse( attrs[ `${ prefix }device-${ marker }` ] ?? '{}' );
				if ( Object.hasOwn( values, key ) ) { expect( typeof values[ key ] ).toBe( 'string' ); attrs[ name ] = values[ key ]; }
			}
		}
		for ( const name of Object.keys( attrs ) ) {
			if ( name.startsWith( prefix ) || name === 'data-blocks-engine-node-id' || ignored.includes( name ) ) delete attrs[ name ];
			else attrs[ name ] = attrs[ name ]!.replace( /--data-blocks-engine-capture-(?:mobile|tablet)(?:-\d+)?(?=\s|$)/g, '' );
		}
		node.attribs = Object.fromEntries( Object.entries( attrs ).sort( ( [ a ], [ b ] ) => a.localeCompare( b ) ) );
	} );
	return $( 'body' ).html();
}

function expectOrderedDeviceEquality( desktop: string, tablet: string, css = '' ) {
	const withStyles = ( body: string ) => `<head><style>${ css }</style></head><body>${ body }</body>`;
	const result = reconcileDeviceDocuments( { desktop: withStyles( desktop ), tablet: withStyles( tablet ) }, selection );
	expect( [ ...result.reconciled ] ).toEqual( [ 'tablet' ] );
	expect( resolveBody( result.body, 'desktop' ) ).toBe( resolveBody( desktop ) );
	expect( resolveBody( result.body, 'tablet' ) ).toBe( resolveBody( tablet ) );
	const $ = cheerio.load( `<body>${ result.body }</body>` );
	const ids = $( '[id]' ).toArray().map( node => node.attribs.id );
	expect( new Set( ids ).size ).toBe( ids.length );
	return { $, evidence: result.evidence.devices.tablet };
}

describe( 'ordered device reconciliation', () => {
	it( 'shares measured descendants and keeps image sources and unmatched content local', () => {
		const page = ( phone: boolean ) => `<main id="feature" ${ prefix }geometry-id="${ phone ? 'g2' : 'g1' }"><div class="${ phone ? 'narrow' : 'wide' }" style="--gap:${ phone ? '0' : '2px' }">${ phone ? '<aside>Notice</aside>' : '' }<p data-hook="copy" ${ ENTRANCE }='${ JSON.stringify( state( phone ? 768 : 1440, 900 ) ) }' data-blocks-engine-node-id="${ phone ? 'n9' : 'n3' }">Text <b>in order</b></p><img id="photo" src="/${ phone ? 'b' : 'a' }.png" ${ prefix }fallback-src="/${ phone ? 'small' : 'large' }.png"><p>${ phone ? 'New' : 'Old' }</p></div></main>`;
		const { $, evidence } = expectOrderedDeviceEquality( page( false ), page( true ), '.wide p,.narrow [data-hook=copy]{color:blue}' );
		expect( $( '#feature' ).attr( `${ prefix }geometry-id` ) ).toBe( 'g1 g2' );
		expect( $( '[data-hook=copy]' ) ).toHaveLength( 1 );
		expect( JSON.parse( $( '[data-hook=copy]' ).attr( ENTRANCE )! ).startupContexts ).toHaveLength( 2 );
		expect( JSON.parse( $( '[data-hook=copy]' ).attr( `${ prefix }device-box-node` )! ) ).toEqual( { tablet: 'n9' } );
		expect( $( 'img' ) ).toHaveLength( 2 );
		expect( evidence.mobileOnlyElements ).toBe( 3 );
	} );

	it.each( [ 'li:first-child', 'li:nth-child(2)', 'li:only-child', 'li:last-child', 'li + li', 'li ~ li' ] )( 'splits only the affected list for %s', selector => {
		const page = ( phone: boolean ) => `<main id="feature" ${ prefix }geometry-id="frame"><ul class="affected">${ phone && !selector.includes( 'last-child' ) ? '<li>Extra</li>' : '' }<li data-hook="item">Item</li>${ phone && selector.includes( 'last-child' ) ? '<li>Extra</li>' : '' }</ul><ol><li>Stable</li></ol></main>`;
		const { $, evidence } = expectOrderedDeviceEquality( page( false ), page( true ), `.affected > ${ selector }{color:red}` );
		expect( $( '.affected' ) ).toHaveLength( 2 );
		expect( $( 'ol' ) ).toHaveLength( 1 );
		expect( evidence.reason ).toContain( 'Structural selectors' );
	} );

	it.each( [ 'glyph-color', 'text-lines', 'ported-embed', 'visual-iframe-width', 'fallback-src' ] )( 'preserves conflicting %s evidence on its own leaf', name => {
		const attribute = `${ prefix }${ name }`;
		const page = ( value: string ) => `<main id="feature" ${ prefix }geometry-id="frame"><div class="card"><p>Shared</p><img src="/icon.png" ${ attribute }="${ value }"></div></main>`;
		const { $, evidence } = expectOrderedDeviceEquality( page( 'first' ), page( 'second' ) );
		expect( $( 'p' ) ).toHaveLength( 1 );
		expect( $( 'img' ).toArray().map( node => node.attribs[ attribute ] ) ).toEqual( [ 'first', 'second' ] );
		expect( evidence.reason ).toContain( `${ name } evidence` );
	} );

	it( 'preserves :empty on a parent with a device-only child', () => {
		const page = ( content: string ) => `<main id="feature" ${ prefix }geometry-id="frame"><div class="box">${ content }</div><p>Shared</p></main>`;
		const { $, evidence } = expectOrderedDeviceEquality( page( '' ), page( '<span>New</span>' ), '.box:empty{min-height:1px}' );
		expect( $( '.box' ) ).toHaveLength( 2 );
		expect( $( 'main p' ) ).toHaveLength( 1 );
		expect( evidence.reason ).toContain( 'Structural selectors' );
	} );

	it( 'replays ancestor classes and leaves inactive copies hidden in the browser', async ( { newContext } ) => {
		const source = ( tablet: boolean ) => `<!doctype html><meta name="viewport" content="width=device-width"><style>.wide p{color:blue}.narrow p{color:green}</style><body><main id="feature" ${ prefix }geometry-id="frame"><div class="${ tablet ? 'narrow' : 'wide' }">${ tablet ? '<aside>Extra</aside>' : '' }<p style="--size:${ tablet ? '1' : '2' }">Shared</p></div></main></body>`;
		const documents = { desktop: source( false ), tablet: source( true ) };
		const assembly = assembleDeviceDocuments( documents, selection );
		expect( cheerio.load( assembly.html )( 'main p' ) ).toHaveLength( 1 );
		for ( const key of [ 'desktop', 'tablet' ] as const ) {
			const context = await newContext( { userAgent: key === 'tablet' ? 'iPad' : 'Desktop' } );
			try {
				const page = await context.newPage();
				const observe = () => page.locator( '#feature' ).evaluate( main => {
					const paragraph = main.querySelector( 'p' )!;
					return [ !!main.querySelector( 'aside' ) && getComputedStyle( main.querySelector( 'aside' )! ).display !== 'none', paragraph.parentElement!.className, getComputedStyle( paragraph ).color ];
				} );
				await page.setContent( documents[ key ] );
				const expected = await observe();
				await page.setContent( installDeviceSelection( assembly.html, assembly ) );
				expect( await observe() ).toEqual( expected );
				await expect( page.locator( 'main aside' ).count() ).resolves.toBe( 1 );
			} finally { await context.close(); }
		}
	} );

	it( 'retains a plain wrapper, but splits a wrapper that owns a layout box', () => {
		const wrapped = `<main ${ prefix }geometry-id="frame"><div id="shell"><section id="sheet">Shared</section></div></main>`;
		const bare = `<main ${ prefix }geometry-id="frame"><section id="sheet">Shared</section></main>`;
		const variants = { ...selection, documents: [ 'desktop', 'tablet', 'mobile' ] };
		const result = reconcileDeviceDocuments( { desktop: wrapped, tablet: wrapped, mobile: bare }, variants );
		const $ = cheerio.load( result.body );
		expect( $( '#sheet' ) ).toHaveLength( 1 );
		expect( $( '#shell > #sheet' ) ).toHaveLength( 1 );
		for ( const key of variants.documents ) expect( resolveBody( result.body, key ) ).toBe( resolveBody( wrapped ) );
		const styled = ( body: string ) => `<style>#shell{display:grid}</style>${ body }`;
		const boxed = reconcileDeviceDocuments( { desktop: styled( wrapped ), tablet: styled( wrapped ), mobile: styled( bare ) }, variants );
		expect( cheerio.load( boxed.body )( 'section' ) ).toHaveLength( 2 );
		for ( const key of variants.documents ) expect( resolveBody( boxed.body, key ) ).toBe( resolveBody( key === 'mobile' ? bare : wrapped ) );
	} );

	it( 'shares the content of a styled wrapper one device lacks, and gives that device no box for it', () => {
		const page = ( wrapped: boolean ) => `<main ${ prefix }geometry-id="frame">${ wrapped ? '<div id="layer" class="layer">' : '' }<section id="sheet"><p>Shared</p></section>${ wrapped ? '</div>' : '' }</main>`;
		const styled = ( body: string ) => `<style>.layer{display:grid;padding:9px}:root:active-view-transition main p{color:red}input:-webkit-autofill p{color:red}</style>${ body }`;
		const result = reconcileDeviceDocuments( { desktop: styled( page( true ) ), tablet: styled( page( false ) ) }, selection );
		const $ = cheerio.load( result.body );
		expect( $( '#sheet' ) ).toHaveLength( 1 );
		expect( JSON.parse( $( '#layer' ).attr( `${ prefix }device-class` )! ) ).toEqual( { desktop: 'layer', tablet: '' } );
		expect( JSON.parse( $( '#layer' ).attr( `${ prefix }device-inline` )! ) ).toEqual( { desktop: '', tablet: 'display:contents' } );
		expect( resolveBody( result.body, 'desktop' )!.replace( ' style=""', '' ) ).toBe( resolveBody( page( true ) ) );
		// A child rule would reach the layer instead of the sheet on the tablet.
		const child = ( body: string ) => `<style>.layer{display:grid}main>section{color:red}</style>${ body }`;
		const split = reconcileDeviceDocuments( { desktop: child( page( true ) ), tablet: child( page( false ) ) }, selection );
		expect( cheerio.load( split.body )( 'section' ) ).toHaveLength( 2 );
	} );

	it( 'shares a frame whose document is copied, though its attested box differs per device', () => {
		const page = ( width: number, marker: string ) => `<main id="feature" ${ prefix }geometry-id="frame"><p>Text ${ width }</p><div><iframe src="https://viewer.example/a.html" width="100%" ${ marker } ${ prefix }visual-iframe-src="https://viewer.example/a.html" ${ prefix }visual-iframe-width="${ width }" ${ prefix }visual-iframe-height="${ width * 2 }"></iframe></div></main>`;
		const frames = ( marker: string ) => cheerio.load( reconcileDeviceDocuments( { desktop: page( 980, marker ), tablet: page( 280, marker ) }, selection ).body )( 'iframe' ).length;
		expect( frames( `${ prefix }embedded-document` ) ).toBe( 1 );
		expect( frames( '' ) ).toBe( 2 );
	} );

	it( 'shares a landmark one device labels, a component one device toggled, and a frame of percentage width', () => {
		const page = ( label: string, state: string, width: number, height = 300 ) => `<main id="feature" ${ prefix }geometry-id="frame"><section${ label }><p>Text ${ width }</p><div${ state }><p>Player</p><iframe src="https://map.example/a" width="100%" ${ prefix }visual-iframe-width="${ width }" ${ prefix }visual-iframe-height="${ height }"></iframe></div></section></main>`;
		const merge = ( tablet: string, css = '' ) => cheerio.load( reconcileDeviceDocuments( { desktop: `<style>${ css }</style>${ page( '', ` ${ prefix }runtime-state-classes="ready"`, 1280 ) }`, tablet: `<style>${ css }</style>${ tablet }` }, selection ).body );
		const $ = merge( page( ' aria-label="Main content"', '', 820 ) );
		expect( [ $( 'section' ).length, $( 'iframe' ).length ] ).toEqual( [ 1, 1 ] );
		expect( $( 'section' ).attr( 'aria-label' ) ).toBe( 'Main content' );
		expect( $( `[${ prefix }runtime-state-classes="ready"]` ) ).toHaveLength( 1 );
		// A stylesheet that reads the label, and another frame height, keep copies apart.
		expect( merge( page( ' aria-label="Main content"', '', 820 ), '[aria-label]{color:red}' )( 'section' ) ).toHaveLength( 2 );
		expect( merge( page( '', '', 820, 240 ) )( 'iframe' ) ).toHaveLength( 2 );
	} );

	it( 'pairs form fields whose ids are new on every load, and never mixes the fields of two devices', () => {
		const field = ( key: string, name: string, popup = '' ) => `<div><label for="${ key }">${ name }</label><div><input id="${ key }"${ popup && ` aria-controls="${ popup }"` }></div></div>`;
		const page = ( fields: string ) => `<main id="feature" ${ prefix }geometry-id="frame"><p>Ask us</p><form>${ fields }<button>Send</button></form></main>`;
		const merge = ( desktop: string, tablet: string, css = '' ) => cheerio.load( reconcileDeviceDocuments( { desktop: `<style>${ css }</style>${ page( desktop ) }`, tablet: `<style>${ css }</style>${ page( tablet ) }` }, selection ).body );
		const desktop = field( 'a1', 'Street', ':r3:-list' ) + field( 'b1', 'Town' );
		const $ = merge( desktop, field( 'a2', 'Street', ':r2:-list' ) + field( 'b2', 'Town' ) );
		expect( [ $( 'form' ).length, $( 'input' ).length, $( 'label' ).length ] ).toEqual( [ 1, 2, 2 ] );
		expect( $( 'label' ).map( ( _, node ) => $( node ).attr( 'for' ) ).get() ).toEqual( $( 'input' ).map( ( _, node ) => $( node ).attr( 'id' ) ).get() );
		// A field only one device asks for keeps the forms apart, around shared text.
		const other = merge( desktop, field( 'a2', 'Street' ) );
		expect( [ other( 'form' ).length, other( 'p' ).length ] ).toEqual( [ 2, 1 ] );
		expect( other( 'form' ).map( ( _, form ) => other( form ).find( 'input' ).length ).get() ).toEqual( [ 2, 1 ] );
	} );

	it( 'shares reordered components only when each has a grid cell of its own', () => {
		const page = ( order: string[] ) => `<main id="feature" ${ prefix }geometry-id="frame">${ order.map( id => `<div id="${ id }"><p>Text ${ id }</p></div>` ).join( '' ) }</main>`;
		const reconcile = ( css: string ) => cheerio.load( reconcileDeviceDocuments( { desktop: `<style>${ css }</style>${ page( [ 'a', 'b', 'c' ] ) }`, tablet: `<style>${ css }</style>${ page( [ 'c', 'b', 'a' ] ) }` }, selection ).body );
		const cells = reconcile( '#a,#b,#c{grid-area:1/1/2/2}' );
		expect( cells( 'p' ) ).toHaveLength( 3 );
		expect( cells( `[${ prefix }device-only]` ) ).toHaveLength( 0 );
		expect( reconcile( '#a,#b{grid-area:1/1/2/2}' )( 'p' ).length ).toBeGreaterThan( 3 );
	} );

	it( 'restates a margin a shared element loses to a hidden sibling, when the lost rule certainly won', () => {
		const page = ( extra: boolean ) => `<main id="feature" ${ prefix }geometry-id="frame"><div class="row"><div id="address"><p>Address</p></div>${ extra ? '<div id="form"><p>Form</p></div>' : '' }</div></main>`;
		const reconcile = ( css: string ) => cheerio.load( reconcileDeviceDocuments( { desktop: `<style>${ css }</style>${ page( true ) }`, tablet: `<style>${ css }</style>${ page( false ) }` }, selection ).body );
		const restated = reconcile( '.row>*{margin-bottom:8px}.row>:last-child{margin-bottom:0}' );
		expect( restated( '#address' ) ).toHaveLength( 1 );
		expect( JSON.parse( restated( '#address' ).attr( `${ prefix }device-inline` )! ) ).toEqual( { desktop: '', tablet: 'margin-bottom:0' } );
		for ( const css of [
			'.row>:last-child{margin-bottom:0}#address{margin-bottom:8px}',
			'.row>*{margin-bottom:8px!important}.row>:last-child{margin-bottom:0}',
			'.row>*{margin-bottom:8px}.row>:last-child{color:red}',
			'.row>*{margin-bottom:8px}@media (min-width:1px){.row>:last-child{margin-bottom:0}}',
		] ) expect( reconcile( css )( 'p:contains(Address)' ), css ).toHaveLength( 2 );
	} );

	it( 'proves three projections, including a tablet that shares the default branch', () => {
		const keys = [ 'desktop', 'tablet', 'mobile' ] as const;
		const fixture = ( index: number ) => {
			const lead = '<li id="lead">Lead</li>', tail = '<li id="tail">Tail</li>';
			const entrance = { ...state( 300 * ( index + 1 ), 900 ), threshold: [ index / 10 ] };
			return `<main id="feature" class="device-${ index }" style="--size:${ index }" ${ prefix }geometry-id="g${ index }"><p data-passive="${ index }" ${ ENTRANCE }='${ JSON.stringify( entrance ) }'>Shared</p><img src="/${ index === 2 ? 'other' : 'default' }.png" loading="${ index ? 'lazy' : 'eager' }" decoding="${ index ? 'async' : 'sync' }" fetchpriority="${ index ? 'low' : 'high' }"><strong data-styled="${ index }">Selector owned</strong><ul>${ index === 2 ? tail + '<li>Extra</li>' + lead : lead + tail }</ul></main>`;
		};
		const css = '[data-styled="0"]{color:red}ul > li:first-child{vertical-align:top}';
		const docs = Object.fromEntries( keys.map( ( key, index ) => [ key, `<style>${ css }</style><body>${ fixture( index ) }</body>` ] ) );
		const result = reconcileDeviceDocuments( docs, { ...selection, documents: [ ...keys ] } );
		expect( [ ...result.reconciled ] ).toEqual( [ 'tablet', 'mobile' ] );
		keys.forEach( ( key, index ) => {
			const ignored = [ 'data-passive', 'loading', 'decoding', 'fetchpriority' ];
			expect( resolveBody( result.body, key, ignored ) ).toBe( resolveBody( fixture( index ), undefined, ignored ) );
		} );
		const $ = cheerio.load( result.body );
		expect( $( 'p' ) ).toHaveLength( 1 );
		expect( $( 'p' ).attr( 'data-passive' ) ).toBe( '0' );
		expect( JSON.parse( $( 'p' ).attr( ENTRANCE )! ) ).toMatchObject( { threshold: [ 0 ], startupContexts: expect.any( Array ) } );
		expect( JSON.parse( $( 'p' ).attr( ENTRANCE )! ).startupContexts ).toHaveLength( 3 );
		expect( $( 'img' ) ).toHaveLength( 2 );
		expect( $( 'strong' ) ).toHaveLength( 3 );
		expect( $( 'ul' ) ).toHaveLength( 1 );
		expect( $( 'li' ) ).toHaveLength( 4 );
	} );

	it( 'keeps the importer device scripts byte-for-byte stable while sharing three documents', () => {
		const page = ( key: string ) => `<!doctype html><meta name="viewport" content="width=device-width"><main id="feature" ${ prefix }geometry-id="frame" class="${ key }">Shared</main>`;
		const variants: DeviceDocumentSelection = { kind: 'device', id: 'runtime-fixture', defaultDocument: 'desktop', documents: [ 'desktop', 'tablet', 'mobile' ], rules: [ { userAgent: 'Tablet', document: 'tablet' }, { userAgent: 'Phone', document: 'mobile' } ], evidence: 'Fixture' };
		const assembly = assembleDeviceDocuments( { desktop: page( 'desktop' ), tablet: page( 'tablet' ), mobile: page( 'mobile' ) }, variants );
		const $ = cheerio.load( installDeviceSelection( assembly.html, assembly ) );
		expect( $( 'main' ) ).toHaveLength( 1 );
		const digest = ( marker: string ) => createHash( 'sha256' ).update( $( `script[${ prefix }device-${ marker }]` ).text() ).digest( 'hex' );
		expect( digest( 'selection' ) ).toBe( 'e62eadd53316b3a6d8e566144e59500515bc0ba27b4e463240ede870d992b937' );
		expect( digest( 'body' ) ).toBe( '7e26102cb99374ac224eccf0e42811b52ae5073d09c40fff482a5f7d9a0756f6' );
	} );

	it( 'retains a list when a changed structural declaration repeats the winning value', () => {
		const frame = ( items: string ) => `<main ${ prefix }geometry-id="frame"><ul>${ items }</ul></main>`;
		const pair = '<li id="first">First</li><li id="last">Last</li>';
		const { $ } = expectOrderedDeviceEquality( frame( `<li>Extra</li>${ pair }` ), frame( pair ), 'li:nth-child(3){margin-bottom:0}#last{margin-bottom:0}' );
		expect( $( 'ul' ) ).toHaveLength( 1 );
		expect( $( 'ul > li' ) ).toHaveLength( 3 );
	} );

	it( 'inserts an island inside an available gap instead of displacing the leading edge', () => {
		const frame = ( items: string ) => `<main ${ prefix }geometry-id="frame"><ul>${ items }</ul></main>`;
		const lead = '<li id="lead">Default lead</li>', tail = '<li id="tail">Shared tail</li>';
		const { $ } = expectOrderedDeviceEquality( frame( lead + tail ), frame( '<li id="extra">Tablet lead</li>' + tail ), '#lead:first-child{color:red}' );
		expect( $( 'ul' ) ).toHaveLength( 1 );
		expect( $( 'li' ).toArray().map( node => node.attribs.id ) ).toEqual( [ 'lead', 'extra', 'tail' ] );
	} );
} );
