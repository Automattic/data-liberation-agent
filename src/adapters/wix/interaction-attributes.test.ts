// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { restoreInteractionAttributes, snapshotInteractionAttributes } from './capture.js';

describe( 'Wix interaction attribute restoration', () => {
	it( 'returns menu items to their resting state after the capture clicked them', () => {
		document.body.innerHTML =
			'<ul><li id="a" data-part="menu-item" data-animation-name="none"></li><li id="b" data-part="menu-item" data-animation-name="wash" data-animation-state="enterDone"></li></ul>';
		snapshotInteractionAttributes();
		const a = document.getElementById( 'a' )!;
		const b = document.getElementById( 'b' )!;
		// What observing an anchor leaves behind.
		a.setAttribute( 'data-animation-name', 'calm' );
		a.setAttribute( 'data-animation-state', 'exitDone' );
		b.setAttribute( 'data-animation-state', 'exitDone' );
		b.setAttribute( 'data-open', 'true' );
		restoreInteractionAttributes();
		expect( a.getAttribute( 'data-animation-name' ) ).toBe( 'none' );
		expect( a.hasAttribute( 'data-animation-state' ) ).toBe( false );
		expect( b.getAttribute( 'data-animation-state' ) ).toBe( 'enterDone' );
		expect( b.hasAttribute( 'data-open' ) ).toBe( false );
	} );

	it( 'returns dialog layers to their resting inline style after a menu was opened and closed', () => {
		document.body.innerHTML =
			'<div id="drawer" role="dialog" style="display: none"><div id="overlay"></div><nav id="nav" style="color: red"></nav></div><div id="outside"></div>';
		snapshotInteractionAttributes();
		// What a drawer's open and close animations leave behind.
		document.getElementById( 'drawer' )!.setAttribute( 'style', 'display: none; opacity: 0' );
		document.getElementById( 'overlay' )!.setAttribute( 'style', 'opacity: 1; visibility: inherit' );
		document.getElementById( 'outside' )!.setAttribute( 'style', 'top: 4px' );
		restoreInteractionAttributes();
		expect( document.getElementById( 'drawer' )!.getAttribute( 'style' ) ).toBe( 'display: none' );
		expect( document.getElementById( 'overlay' )!.hasAttribute( 'style' ) ).toBe( false );
		expect( document.getElementById( 'nav' )!.getAttribute( 'style' ) ).toBe( 'color: red' );
		// Only dialog layers are restored.
		expect( document.getElementById( 'outside' )!.getAttribute( 'style' ) ).toBe( 'top: 4px' );
	} );

	it( 'is a no-op without a snapshot', () => {
		document.body.innerHTML = '<li data-part="menu-item" data-animation-name="calm"></li>';
		restoreInteractionAttributes();
		expect( document.querySelector( 'li' )!.getAttribute( 'data-animation-name' ) ).toBe( 'calm' );
	} );
} );
