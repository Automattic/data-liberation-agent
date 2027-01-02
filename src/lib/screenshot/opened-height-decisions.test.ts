import { expect, it } from 'vitest';
import { followWindowHeight, holdsWindowHeight } from './opened-height-decisions.js';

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
