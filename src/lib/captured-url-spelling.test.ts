import { describe, expect, it } from 'vitest';
import { respellCapturedUrls } from './captured-url-spelling.js';

const page = 'https://example.com/post/';
const crop = new URL( '/uploads/é-300x200.png', page ).href;
const lower = crop.replace( '%C3%A9', '%c3%a9' );

describe( 'respellCapturedUrls', () => {
	const respell = respellCapturedUrls( new Set( [ crop, `${ crop }?a=1&b=2` ] ) );

	it.each( [
		[ 'a raw src', '<img src="/uploads/é-300x200.png">', `<img src="${ crop }">` ],
		[ 'a document-relative src', '<img src="../uploads/é-300x200.png">', `<img src="${ crop }">` ],
		[ 'an unquoted lower-case CSS url()', `a{background:url(${ lower })}`, `a{background:url(${ crop })}` ],
		[ 'a fragment', `<use href="${ lower }#a"/>`, `<use href="${ crop }#a"/>` ],
		[ 'an escaped query', '<img src="/uploads/é-300x200.png?a=1&amp;b=2">', `<img src="${ crop }?a=1&amp;b=2">` ],
		[ 'JSON in a data attribute', `<a data-x="{&quot;u&quot;:&quot;${ lower }&quot;}">`, `<a data-x="{&quot;u&quot;:&quot;${ crop }&quot;}">` ],
		[ 'a bare URL', lower, crop ],
	] )( 'respells %s', ( _name, content, expected ) => {
		expect( respell( content, page ) ).toBe( expected );
	} );

	it( 'leaves uncaptured, longer, already matching, invalid and inline references as written', () => {
		for ( const content of [ '<img src="/uploads/é.png">', `<img src="${ lower }/extra">`, `<img src="${ new URL( crop ).pathname }">`, '<img src="/uploads/%é%zz.png">', '<img src="http://%é">', '<img src="data:image/svg+xml,%3csvg é">' ] )
			expect( respell( content, page ) ).toBe( content );
	} );

	it( 'prefers a captured file over a queued spelling, and keeps a spelling with its own file', () => {
		expect( respellCapturedUrls( new Set( [ crop ] ), [ lower ] )( lower, page ) ).toBe( crop );
		expect( respellCapturedUrls( new Set(), [ crop ] )( lower, page ) ).toBe( crop );
		expect( respellCapturedUrls( new Set( [ crop, lower ] ) )( lower, page ) ).toBe( lower );
	} );
} );
