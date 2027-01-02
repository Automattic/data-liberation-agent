/**
 * Decides which lengths of a recorded panel follow the window height, from the
 * panel as `interaction-capture.ts` read it when opened at several heights.
 *
 * Only declared lengths count: inline styles, and the rules recorded with the
 * panel. Each is known by its place (the element's position in the panel, or
 * the rule's selector) and property, so the readings are compared as text and
 * the recorded text is changed in place.
 *
 * A length follows when it equals the window height, within a pixel, at every
 * height. One that changes in any other way (a clamp, a share of the height)
 * leaves its whole declaration as captured, and a panel that shows other
 * elements or text when opened again is left as captured altogether.
 *
 * It is stored as `100dvh`, not the `100vh` of the page at rest. Script reads
 * `innerHeight`, which on a phone is the height left beside the browser's
 * toolbar; `100vh` is the height without it, and would put the end of a panel
 * that fills the screen behind that toolbar again.
 */
const PIXEL_LENGTH = /(?<![\w.-])(-?\d+(?:\.\d+)?)px(?![\w-])/;
/** A start tag of serialized markup, whose attribute values are always double-quoted: its name, then its attributes. */
const START_TAG = /<([a-z][^\s>]*)((?:\s[^\s=>]+="[^"]*")*)>/gi;

/** A recorded panel: its markup, the rules its opening added, and those that styled it before. */
export interface PanelStyles { html: string; css?: string; baselineRules?: string[] }
/** The panel as opened at one window height. */
export interface OpenedReading { height: number; panel: PanelStyles }

/** The text around the pixel lengths at even positions, their numbers at odd ones. */
const split = ( value: string ): string[] => /url\(|["']/i.test( value ) ? [ value ] : value.split( PIXEL_LENGTH );

const equalsHeight = ( length: string | undefined, height: number ): boolean => Math.abs( Number( length ) - height ) <= 1;

/** Whether a value holds a length equal to the window height: the only ones worth a probe. */
export function holdsWindowHeight( value: string, height: number ): boolean {
	return split( value ).some( ( part, index ) => index % 2 === 1 && equalsHeight( part, height ) );
}

/** The value with its following lengths tied to the window, or undefined when none follows or another part changed. */
export function followWindowHeight( readings: ReadonlyArray< { height: number; value: string } > ): string | undefined {
	if ( new Set( readings.map( reading => reading.height ) ).size < 2 ) return undefined;
	const values = readings.map( reading => split( reading.value ) );
	const first = values[ 0 ]!;
	if ( values.some( parts => parts.length !== first.length ) ) return undefined;
	let follows = false;
	const css: string[] = [];
	for ( const [ index, part ] of first.entries() ) {
		if ( index % 2 === 1 && readings.every( ( { height }, at ) => equalsHeight( values[ at ]![ index ], height ) ) ) {
			follows = true;
			css.push( '100dvh' );
		} else if ( values.every( parts => parts[ index ] === part ) ) css.push( index % 2 === 1 ? `${ part }px` : part );
		else return undefined;
	}
	return follows ? css.join( '' ) : undefined;
}

/** The panel with every declared value replaced by what `change` returns for it. */
function mapDeclarations( panel: PanelStyles, change: ( at: string, value: string ) => string ): PanelStyles {
	const seen = new Map< string, number >();
	const inText = ( css: string, place: string ): string => {
		const path = [ place ];
		return css.replace( /([^;{}]*)([;{}]|$)/g, ( whole: string, text: string, end: string ) => {
			if ( end === '{' ) {
				path.push( text.trim() );
				return whole;
			}
			const [ declaration, property, value ] = /^(\s*[\w-]+\s*:\s*)(.*\S)/s.exec( text ) ?? [];
			const name = property && `${ path.join( '{' ) }{${ property.trim() }`;
			if ( end === '}' && path.length > 1 ) path.pop();
			if ( ! name ) return whole;
			const repeat = seen.get( name ) ?? 0;
			seen.set( name, repeat + 1 );
			return property + change( name + repeat, value! ) + whole.slice( declaration!.length );
		} );
	};
	let element = 0;
	return {
		html: panel.html.replace( START_TAG, ( _tag, name: string, attributes: string ) => {
			const place = String( element++ );
			return `<${ name }${ attributes.replace( /(\sstyle=")([^"]*)/i, ( _style, start: string, css: string ) => start + inText( css, place ) ) }>`;
		} ),
		...( panel.css === undefined ? {} : { css: inText( panel.css, '' ) } ),
		...( panel.baselineRules ? { baselineRules: panel.baselineRules.map( rule => inText( rule, '' ) ) } : {} ),
	};
}

/** Every declared value that holds a pixel length, by its place. */
export function readLengths( panel: PanelStyles ): Map< string, string > {
	const lengths = new Map< string, string >();
	mapDeclarations( panel, ( at, value ) => {
		if ( PIXEL_LENGTH.test( value ) ) lengths.set( at, value );
		return value;
	} );
	return lengths;
}

/** The values to store for the lengths that follow, by their place. The first reading is the recorded panel. */
export function followedLengths( readings: readonly OpenedReading[] ): Map< string, string > {
	const content = ( { html }: PanelStyles ) => html.replace( START_TAG, '<$1>' );
	const recorded = readings[ 0 ]!.panel;
	if ( readings.some( ( { panel } ) => content( panel ) !== content( recorded ) ) ) return new Map();
	const values = readings.map( ( { panel } ) => readLengths( panel ) );
	return new Map( [ ...values[ 0 ]!.keys() ].flatMap( at => {
		const css = followWindowHeight( readings.map( ( { height }, index ) => ( { height, value: values[ index ]!.get( at ) ?? '' } ) ) );
		return css ? [ [ at, css ] as const ] : [];
	} ) );
}

/** The panel with those values in place; everything else stays byte for byte. */
export function withLengths( panel: PanelStyles, lengths: ReadonlyMap< string, string > ): PanelStyles {
	return mapDeclarations( panel, ( at, value ) => lengths.get( at ) ?? value );
}
