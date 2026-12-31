import { describe, expect, it } from 'vitest';
import { decodeCssUrl } from './css-url-escapes.js';

describe( 'CSS URL spelling', () => {
	it( 'decodes punctuation and hexadecimal escapes using CSS token semantics', () => {
		expect( decodeCssUrl( String.raw`https\:\/\/cdn.example\/photo.png` ) ).toBe( 'https://cdn.example/photo.png' );
		expect( decodeCssUrl( String.raw`\68 ttps\3a \/\/cdn.example/pic\20 name.png` ) ).toBe( 'https://cdn.example/pic name.png' );
		expect( decodeCssUrl( '\\0 \\110000 \\d800 ' ) ).toBe( '\ufffd\ufffd\ufffd' );
		expect( decodeCssUrl( 'a\\\nb' ) ).toBe( 'ab' );
	} );

} );
