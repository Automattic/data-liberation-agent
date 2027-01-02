import { expect, it } from 'vitest';
import { followedLengths, followWindowHeight, holdsWindowHeight, withLengths, type PanelStyles } from './opened-height-decisions.js';

it.each( [
	[ '542px', true ],
	[ 'calc(541.5px/var(--zoom, 1))', true ],
	[ 'translateY(540px)', false ],
	[ '1542px', false ],
	[ '-542px', false ],
	[ 'url(photo-542px.png)', false ],
	[ 'var(--size-542px)', false ],
] )( 'holds the window height: %s', ( value, expected ) => {
	expect( holdsWindowHeight( value, 542 ) ).toBe( expected );
} );

it.each( [
	[ 'a length', [ '542px', '405px', '679px' ], '100dvh' ],
	[ 'within a pixel', [ '541.5px', '404.5px', '678.5px' ], '100dvh' ],
	[ 'beside a var()', [ 'calc(542px/var(--zoom, 1))', 'calc(405px/var(--zoom, 1))', 'calc(679px/var(--zoom, 1))' ], 'calc(100dvh/var(--zoom, 1))' ],
	[ 'beside a fixed length', [ 'calc(542px - 60px)', 'calc(405px - 60px)', 'calc(679px - 60px)' ], 'calc(100dvh - 60px)' ],
	[ 'a fixed length', [ '542px', '542px', '542px' ], undefined ],
	[ 'a clamped length', [ '542px', '405px', '600px' ], undefined ],
	[ 'beside a length that moves otherwise', [ '542px 271px', '405px 202px', '679px 339px' ], undefined ],
	[ 'a value rewritten in another form', [ '542px', 'calc(405px)', '679px' ], undefined ],
	[ 'a declaration that is gone', [ '542px', '', '679px' ], undefined ],
] as const )( 'follows the window height: %s', ( _name, values, expected ) => {
	expect( followWindowHeight( [ 542, 405, 679 ].map( ( height, index ) => ( { height, value: values[ index ]! } ) ) ) ).toBe( expected );
} );

it( 'proves nothing while the window height did not change', () => {
	expect( followWindowHeight( [ { height: 542, value: '542px' }, { height: 542, value: '542px' } ] ) ).toBeUndefined();
} );

const panelAt = ( height: number, changes: Partial< PanelStyles > = {} ): PanelStyles => ( {
	html: `<div id="menu" style="--box: ${ height }px; width: 300px"><p title="a > b" style="font-family: &quot;A&quot;; height: ${ height }px">542px</p></div>`,
	css: `@media (min-height: 542px) { #menu { top: 0px; height: calc(${ height }px/var(--zoom, 1)); } }\n#menu { min-height: ${ height }px; }\n#menu { min-height: 542px; }`,
	baselineRules: [ `#menu p { max-height: ${ height }px }` ],
	...changes,
} );
const store = ( changed: Partial< PanelStyles > = {} ) => {
	const recorded = panelAt( 542 );
	return withLengths( recorded, followedLengths( [ 542, 405, 679 ].map( height => ( { height, panel: height === 542 ? recorded : panelAt( height, height === 679 ? changed : {} ) } ) ) ) );
};

it( 'changes only the declared lengths that follow', () => {
	expect( store() ).toEqual( {
		html: '<div id="menu" style="--box: 100dvh; width: 300px"><p title="a > b" style="font-family: &quot;A&quot;; height: 100dvh">542px</p></div>',
		css: '@media (min-height: 542px) { #menu { top: 0px; height: calc(100dvh/var(--zoom, 1)); } }\n#menu { min-height: 100dvh; }\n#menu { min-height: 542px; }',
		baselineRules: [ '#menu p { max-height: 100dvh }' ],
	} );
} );

it( 'finds a rule the later opening wrote anew among the added ones', () => {
	const rule = ( height: number ) => `#menu { height: ${ height }px; }`, html = '<div id="menu"></div>';
	const recorded: PanelStyles = { html, baselineRules: [ rule( 542 ) ] };
	const followed = followedLengths( [ { height: 542, panel: recorded }, { height: 405, panel: { html, css: rule( 405 ) } }, { height: 679, panel: { html, css: rule( 679 ) } } ] );
	expect( withLengths( recorded, followed ).baselineRules ).toEqual( [ '#menu { height: 100dvh; }' ] );
} );

it.each( [
	[ 'another text', panelAt( 679 ).html.replace( '>542px<', '>Sale<' ) ],
	[ 'another element', panelAt( 679 ).html.replace( '</p>', '</p><p></p>' ) ],
] )( 'keeps a panel that shows %s when opened again', ( _name, html ) => {
	expect( store( { html } ) ).toEqual( panelAt( 542 ) );
} );

it( 'ignores an attribute that differs when opened again', () => {
	expect( store( { html: panelAt( 679 ).html.replace( 'id="menu"', 'id="menu" data-seen=""' ) } ).html ).toContain( '--box: 100dvh;' );
} );
