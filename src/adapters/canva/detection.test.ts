import { expect, it } from 'vitest';
import { detectFromDocument } from '../../lib/detect-platform/detect-platform.js';

it( 'detects Canva website exports on hosted and custom domains', () => {
	const detect = ( url: string, html = '' ) => detectFromDocument( url, new Headers(), html ).platform;
	expect( detect( 'https://owner.my.canva.site/story' ) ).toBe( 'canva' );
	expect( detect( 'https://example.com/story', `<meta content='export_website' name="app-name">` ) ).toBe( 'canva' );
	expect( detect( 'https://example.com/story', '<meta name="app-name" content="other">' ) ).not.toBe( 'canva' );
} );
