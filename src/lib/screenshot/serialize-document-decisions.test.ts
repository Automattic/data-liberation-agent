import { describe, expect, it } from 'vitest';
import { isSrcsetShaped, parseSrcset } from '../srcset.js';
import {
	closesParagraph,
	dropsRuntimeHook,
	durableImageUrl,
	firstDurableUrl,
	imageAspectRatio,
	isHiddenStyle,
	isLazySrcAttribute,
	isLoadedBackground,
	isRawTextElement,
	isRuntimeHookCandidate,
	lazyBackgroundUrl,
	lazyImageSource,
	paintsBox,
	renderedSourceSpelling,
	revealBoxSignature,
	SERIALIZE_DOCUMENT_DECISION_SOURCES,
	sentinelMismatch,
	slidePageOffsets,
	type ImageRatioFacts,
	type LazyImageFacts,
	type PaintFacts,
	type RuntimeHookFacts,
} from './serialize-document-decisions.js';

const base = 'https://example.com/blog/post';
const durable = ( value: string | null | undefined ) => durableImageUrl( value, base, isSrcsetShaped );
const firstUrl = ( srcset: string ) => firstDurableUrl( parseSrcset( srcset ).map( ( candidate ) => candidate.url ), durable );
const GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

describe( 'paintsBox', () => {
	const bare: PaintFacts = {
		backgroundImage: 'none', backgroundColor: 'rgba(0, 0, 0, 0)',
		borderTopWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px',
		outlineStyle: 'none', outlineWidth: '3px', boxShadow: 'none',
	};
	const cases: Array< { name: string; style: Partial< PaintFacts >; paints: boolean } > = [
		{ name: 'nothing', style: {}, paints: false },
		{ name: 'transparent keyword', style: { backgroundColor: 'transparent' }, paints: false },
		{ name: 'a background colour', style: { backgroundColor: 'rgb(255, 0, 0)' }, paints: true },
		{ name: 'a background image', style: { backgroundImage: 'url("a.png")' }, paints: true },
		{ name: 'one border', style: { borderLeftWidth: '1px' }, paints: true },
		{ name: 'an outline', style: { outlineStyle: 'solid' }, paints: true },
		{ name: 'a zero-width outline', style: { outlineStyle: 'solid', outlineWidth: '0px' }, paints: false },
		{ name: 'a shadow', style: { boxShadow: 'rgb(0, 0, 0) 0px 1px 2px 0px' }, paints: true },
	];
	it.each( cases )( '$name → $paints', ( { style, paints } ) => {
		expect( paintsBox( { ...bare, ...style } ) ).toBe( paints );
	} );
} );

describe( 'runtime hook verdicts', () => {
	const hook: RuntimeHookFacts = { namespaceURI: 'http://www.w3.org/1999/xhtml', localName: 'app-hook', hasShadowRoot: false, childElementCount: 0, text: '  ', hasParent: true };
	const cases: Array< { name: string; facts: Partial< RuntimeHookFacts >; candidate: boolean } > = [
		{ name: 'an empty custom element', facts: {}, candidate: true },
		{ name: 'a built-in element', facts: { localName: 'div' }, candidate: false },
		{ name: 'an SVG element', facts: { namespaceURI: 'http://www.w3.org/2000/svg', localName: 'font-face' }, candidate: false },
		{ name: 'a shadow host', facts: { hasShadowRoot: true }, candidate: false },
		{ name: 'an element with children', facts: { childElementCount: 1 }, candidate: false },
		{ name: 'an element with text', facts: { text: 'Hi' }, candidate: false },
		{ name: 'a detached element', facts: { hasParent: false }, candidate: false },
	];
	it.each( cases )( '$name → candidate $candidate', ( { facts, candidate } ) => {
		expect( isRuntimeHookCandidate( { ...hook, ...facts } ) ).toBe( candidate );
	} );
	it.each( [
		{ paints: false, before: '0,0,10,10', after: '0,0,10,10', drops: true },
		{ paints: false, before: '0,0,10,10', after: '0,0,10,0', drops: false },
		{ paints: true, before: '0,0,10,10', after: '0,0,10,10', drops: false },
	] )( 'paints $paints, layout $before → $after drops $drops', ( { drops, ...facts } ) => {
		expect( dropsRuntimeHook( facts ) ).toBe( drops );
	} );
} );

describe( 'image urls', () => {
	it.each( [
		{ value: '/a.jpg', url: 'https://example.com/a.jpg' },
		{ value: ' a.jpg ', url: 'https://example.com/blog/a.jpg' },
		{ value: GIF, url: '' },
		{ value: 'blob:https://example.com/x', url: '' },
		{ value: 'a.jpg 1x, b.jpg 2x', url: '' },
		{ value: 'data:image/png;base64,AAAA', url: '' },
		{ value: null, url: '' },
	] )( 'durable $value → $url', ( { value, url } ) => {
		expect( durable( value ) ).toBe( url );
	} );
	it( 'takes the first durable srcset candidate', () => {
		expect( firstUrl( `${ GIF } 1x, /b.jpg 2x` ) ).toBe( 'https://example.com/b.jpg' );
		expect( firstUrl( '' ) ).toBe( '' );
	} );
	it( 'keeps the authored spelling of the rendered picture candidate', () => {
		expect( renderedSourceSpelling( [ ' /a.jpg ', '/b.jpg' ], 'https://example.com/a.jpg', durable ) ).toBe( '/a.jpg' );
		expect( renderedSourceSpelling( [ '/b.jpg' ], 'https://example.com/a.jpg', durable ) ).toBe( 'https://example.com/a.jpg' );
	} );
} );

describe( 'imageAspectRatio', () => {
	const cases: Array< { name: string; facts: ImageRatioFacts; ratio: string | null } > = [
		{ name: 'no ratio', facts: { aspectRatio: 'auto', widthAttribute: null, heightAttribute: null, renderedWidth: 100, renderedHeight: 50 }, ratio: null },
		{ name: 'an attribute hint', facts: { aspectRatio: 'auto 4 / 3', widthAttribute: '400', heightAttribute: '300', renderedWidth: 100, renderedHeight: 50 }, ratio: null },
		{ name: 'an auto ratio from CSS', facts: { aspectRatio: 'auto 16 / 9', widthAttribute: null, heightAttribute: null, renderedWidth: 160, renderedHeight: 90.5 }, ratio: '160 / 90.5' },
		{ name: 'a fixed authored ratio left to the stylesheet', facts: { aspectRatio: '1 / 1', widthAttribute: null, heightAttribute: null, renderedWidth: 120, renderedHeight: 80 }, ratio: null },
		{ name: 'an unrendered image', facts: { aspectRatio: 'auto 1 / 1', widthAttribute: null, heightAttribute: null, renderedWidth: 0, renderedHeight: 80 }, ratio: null },
	];
	it.each( cases )( '$name → $ratio', ( { facts, ratio } ) => {
		expect( imageAspectRatio( facts ) ).toBe( ratio );
	} );
} );

describe( 'lazy images', () => {
	it.each( [
		{ attribute: '', shaped: false, lazy: true },
		{ attribute: GIF, shaped: false, lazy: true },
		{ attribute: 'blob:x', shaped: false, lazy: true },
		{ attribute: 'a.jpg 1x, b.jpg 2x', shaped: true, lazy: true },
		{ attribute: '/a.jpg', shaped: false, lazy: false },
	] )( '$attribute is lazy: $lazy', ( { attribute, shaped, lazy } ) => {
		expect( isLazySrcAttribute( attribute, shaped ) ).toBe( lazy );
	} );
	const lazy: LazyImageFacts = { attribute: GIF, shaped: false, currentSrc: '', dataSources: [ null, null, null, null ], srcset: null, dataSrcset: null, pictureSrcset: null };
	const cases: Array< { name: string; facts: Partial< LazyImageFacts >; source: string } > = [
		{ name: 'currentSrc first', facts: { currentSrc: '/now.jpg', dataSources: [ '/data.jpg', null, null, null ] }, source: 'https://example.com/now.jpg' },
		{ name: 'a data attribute', facts: { dataSources: [ null, '/lazy.jpg', null, null ] }, source: 'https://example.com/lazy.jpg' },
		{ name: 'data-srcset', facts: { dataSrcset: '/s.jpg 1x' }, source: 'https://example.com/s.jpg' },
		{ name: 'the density list itself', facts: { attribute: '/d.jpg 1x, /e.jpg 2x', shaped: true }, source: 'https://example.com/d.jpg' },
		{ name: 'a picture source', facts: { pictureSrcset: '/p.jpg' }, source: 'https://example.com/p.jpg' },
		{ name: 'nothing loaded', facts: {}, source: '' },
		{ name: 'the attribute already', facts: { attribute: 'https://example.com/x.jpg', currentSrc: 'https://example.com/x.jpg' }, source: '' },
	];
	it.each( cases )( '$name → $source', ( { facts, source } ) => {
		expect( lazyImageSource( { ...lazy, ...facts }, durable, firstUrl ) ).toBe( source );
	} );
} );

describe( 'lazy backgrounds', () => {
	it.each( [
		{ status: 'loaded', painted: 'url("a.jpg")', loaded: true },
		{ status: 'loaded', painted: 'none', loaded: false },
		{ status: 'loaded', painted: `url("${ GIF }")`, loaded: false },
		{ status: null, painted: 'url("a.jpg")', loaded: false },
	] )( '$status / $painted loaded: $loaded', ( { status, painted, loaded } ) => {
		expect( isLoadedBackground( status, painted ) ).toBe( loaded );
	} );
	it.each( [
		{ declared: 'url("/bg.jpg")', painted: 'none', url: 'https://example.com/bg.jpg' },
		{ declared: '/bg.jpg', painted: `url("${ GIF }")`, url: 'https://example.com/bg.jpg' },
		{ declared: '/bg.jpg', painted: 'url("https://example.com/bg.jpg")', url: '' },
		{ declared: null, painted: 'none', url: '' },
	] )( '$declared over $painted → $url', ( { declared, painted, url } ) => {
		expect( lazyBackgroundUrl( declared, painted, durable ) ).toBe( url );
	} );
	it( 'classifies hidden pre-load states and box signatures', () => {
		expect( isHiddenStyle( { visibility: 'hidden', opacity: '1' } ) ).toBe( true );
		expect( isHiddenStyle( { visibility: 'visible', opacity: '0' } ) ).toBe( true );
		expect( isHiddenStyle( { visibility: 'visible', opacity: '0.5' } ) ).toBe( false );
		expect( revealBoxSignature( { display: 'block', position: 'static', width: '1px', height: '2px', top: 'auto', left: 'auto', transform: 'none' } ) ).toBe( 'block|static|1px|2px|auto|auto|none' );
	} );
} );

describe( 'parser stability and sentinels', () => {
	it.each( [ [ 'script', true ], [ 'TEXTAREA', true ], [ 'p', false ], [ 'span', false ] ] as const )( 'raw text %s → %s', ( name, raw ) => {
		expect( isRawTextElement( name ) ).toBe( raw );
	} );
	it.each( [
		[ 'http://www.w3.org/1999/xhtml', 'div', true ],
		[ 'http://www.w3.org/1999/xhtml', 'h3', true ],
		[ 'http://www.w3.org/1999/xhtml', 'span', false ],
		[ 'http://www.w3.org/2000/svg', 'g', false ],
	] as const )( '%s %s closes a paragraph: %s', ( namespace, name, closes ) => {
		expect( closesParagraph( namespace, name ) ).toBe( closes );
	} );
	it( 'names the first sentinel property whose evidence changed', () => {
		const properties = [ 'position', 'display' ];
		expect( sentinelMismatch( properties, [ 'static', 'block' ], { position: 'static', display: 'block' } ) ).toBeUndefined();
		expect( sentinelMismatch( properties, [ 'static', 'block' ], { position: 'static', display: 'flex' } ) ).toBe( 'display' );
		expect( sentinelMismatch( properties, [ 'static', 'block' ], undefined ) ).toBeUndefined();
	} );
} );

describe( 'slidePageOffsets', () => {
	const slides = ( width: number, ...transforms: string[] ) => transforms.map( transform => ( { transform, width } ) );
	it.each( [
		{ name: 'slides paged by whole widths', given: slides( 612, 'translateX(-3060px)', 'translateX(-3060px)' ), expected: [ 'translateX(-500%)', 'translateX(-500%)' ] },
		{ name: 'fractional widths and 3d form', given: slides( 389.5, 'translate3d(-779px, 0px, 0px)', 'translate3d(-779px, 0px, 0px)' ), expected: [ 'translateX(-200%)', 'translateX(-200%)' ] },
		{ name: 'a wrapped slide beside paged ones', given: slides( 100, 'translateX(200px)', 'translateX(-100px)', 'translateX(-100px)' ), expected: [ 'translateX(200%)', 'translateX(-100%)', 'translateX(-100%)' ] },
		{ name: 'an offset caught between slides', given: slides( 612, 'translateX(-3400px)', 'translateX(-3400px)' ), expected: [ null, null ] },
		{ name: 'items placed on a grid', given: slides( 300, 'translate(300px, 0px)', 'translate(600px, 0px)' ), expected: [ null, null ] },
		{ name: 'a vertical offset', given: slides( 300, 'translate(300px, 40px)', 'translate(300px, 40px)' ), expected: [ null, null ] },
		{ name: 'a single moved track', given: slides( 612, 'translateX(-1224px)' ), expected: [ null ] },
		{ name: 'the first slide at rest', given: slides( 612, 'translateX(0px)', 'translateX(0px)' ), expected: [ null, null ] },
		{ name: 'an unmeasured width', given: slides( 0, 'translateX(-612px)', 'translateX(-612px)' ), expected: [ null, null ] },
	] )( '$name', ( { given, expected } ) => {
		expect( slidePageOffsets( given ) ).toEqual( expected );
	} );
} );

it( 'rehydrates every decision from its own source text', () => {
	for ( const [ name, source ] of Object.entries( SERIALIZE_DOCUMENT_DECISION_SOURCES ) ) {
		expect( typeof new Function( 'return (' + source + ')' )(), name ).toBe( 'function' );
	}
	const rehydrated = new Function( 'return (' + SERIALIZE_DOCUMENT_DECISION_SOURCES.imageAspectRatio + ')' )() as typeof imageAspectRatio;
	expect( rehydrated( { aspectRatio: 'auto 16 / 9', widthAttribute: null, heightAttribute: null, renderedWidth: 160, renderedHeight: 90 } ) ).toBe( '160 / 90' );
} );
