import { describe, expect, it } from 'vitest';
import { WIX_CLASSIC_DEVICE_SELECTION, WIX_STUDIO_DEVICE_SELECTION, wixDocumentSelection } from './document-selection.js';
import { selectedDocument } from '../../lib/document-selection.js';

describe( 'classic Wix source request identity', () => {
	it( 'keeps tablet distinct even when its UA includes Mobile', () => {
		expect( selectedDocument( WIX_CLASSIC_DEVICE_SELECTION, 'Mozilla/5.0 (iPad; CPU OS 12_2) Mobile/15E148 Safari' ) ).toBe( 'tablet' );
		expect( selectedDocument( WIX_CLASSIC_DEVICE_SELECTION, 'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) Chrome Safari' ) ).toBe( 'tablet' );
		expect( selectedDocument( WIX_CLASSIC_DEVICE_SELECTION, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7) Mobile Safari' ) ).toBe( 'mobile' );
		expect( selectedDocument( WIX_CLASSIC_DEVICE_SELECTION, 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome Mobile Safari' ) ).toBe( 'mobile' );
		expect( selectedDocument( WIX_CLASSIC_DEVICE_SELECTION, 'Opera/9.80 (Android; Opera Mini/32.0.2254; U; en) Presto Version/12.16' ) ).toBe( 'mobile' );
		expect( selectedDocument( WIX_CLASSIC_DEVICE_SELECTION, 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome Safari' ) ).toBe( 'desktop' );
	} );
	it( 'declares selection only for captured classic desktop and optimized phone identities', () => {
		const desktop = '<meta id="wixDesktopViewport" name="viewport" content="width=device-width"><body>';
		const mobile = '<meta id="wixMobileViewport" name="viewport" content="width=320"><body class="device-mobile-optimized">';
		expect( wixDocumentSelection( { desktop, mobile } ) ).toBe( WIX_CLASSIC_DEVICE_SELECTION );
		expect( wixDocumentSelection( { desktop, mobile: mobile.replace( 'device-mobile-optimized', 'responsive device-mobile-optimized' ) } ) ).toBeUndefined();
		expect( wixDocumentSelection( { desktop, mobile: desktop } ) ).toBeUndefined();
	} );

	it( 'selects responsive (Studio) documents by phone identity, serving tablets the desktop document', () => {
		const phone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Mobile/15E148 Safari';
		expect( selectedDocument( WIX_STUDIO_DEVICE_SELECTION, phone ) ).toBe( 'mobile' );
		expect( selectedDocument( WIX_STUDIO_DEVICE_SELECTION, 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome Mobile Safari' ) ).toBe( 'mobile' );
		expect( selectedDocument( WIX_STUDIO_DEVICE_SELECTION, 'Opera/9.80 (Android; Opera Mini/32.0.2254; U; en) Presto Version/12.16' ) ).toBe( 'mobile' );
		expect( selectedDocument( WIX_STUDIO_DEVICE_SELECTION, 'Mozilla/5.0 (iPad; CPU OS 12_2) Mobile/15E148 Safari' ) ).toBe( 'desktop' );
		expect( selectedDocument( WIX_STUDIO_DEVICE_SELECTION, 'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) Chrome Safari' ) ).toBe( 'desktop' );
		expect( selectedDocument( WIX_STUDIO_DEVICE_SELECTION, 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome Safari' ) ).toBe( 'desktop' );
	} );
	it( 'declares Studio selection only for a responsive desktop and its device-mobile-responsive phone document', () => {
		const viewport = '<meta id="wixDesktopViewport" name="viewport" content="width=device-width, initial-scale=1">';
		const desktop = `${ viewport }<body class="responsive">`;
		const mobile = `${ viewport }<body class="device-mobile-responsive responsive">`;
		expect( wixDocumentSelection( { desktop, mobile } ) ).toBe( WIX_STUDIO_DEVICE_SELECTION );
		// The same responsive document for every identity is one width-driven document.
		expect( wixDocumentSelection( { desktop, mobile: desktop } ) ).toBeUndefined();
		// A phone document marked as the phone identity on a non-responsive desktop is not Studio.
		expect( wixDocumentSelection( { desktop: `${ viewport }<body>`, mobile } ) ).toBeUndefined();
		expect( wixDocumentSelection( { desktop: desktop.replace( 'wixDesktopViewport', 'other' ), mobile } ) ).toBeUndefined();
	} );
} );

