/**
 * Decides which lengths of an opened panel follow the window height, from the
 * values `opened-height-facts.ts` read at several heights.
 *
 * A length follows when it equals the window height, within a pixel, at every
 * height. One that changes in any other way (a clamp, a share of the height)
 * leaves its whole declaration as captured.
 *
 * It is stored as `100dvh`, not the `100vh` of the page at rest. Script reads
 * `innerHeight`, which on a phone is the height left beside the browser's
 * toolbar; `100vh` is the height without it, and would put the end of a panel
 * that fills the screen behind that toolbar again.
 */
const PIXEL_LENGTH = /(?<![\w.-])(-?\d+(?:\.\d+)?)px(?![\w-])/;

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
