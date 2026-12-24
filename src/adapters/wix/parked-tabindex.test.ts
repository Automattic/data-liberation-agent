import { expect, it } from 'vitest';
import { capture } from './capture.js';

// Reduced from alephexperts.com /blog/, whose post gallery parks off-screen slides (Automattic/blocks-engine#9678).
it.each( [
	[ 'a link with no tabindex of its own', '<a class="t" href="/post/a" tabindex="-1" data-restore-tabindex="null"><h2>S</h2></a>', '<a class="t" href="/post/a"><h2>S</h2></a>' ],
	[ 'an item that was focusable', '<div data-idx="0" tabindex="-1" aria-label="Plus d\'actions > ici" data-restore-tabindex="0">S</div>', '<div data-idx="0" tabindex="0" aria-label="Plus d\'actions > ici">S</div>' ],
	[ 'an element the source itself keeps out of the tab order', '<a href="/x" tabindex="-1">S</a>', '<a href="/x" tabindex="-1">S</a>' ],
	[ 'markup quoted in an attribute', '<div data-state="{&quot;html&quot;:&quot;<a tabindex=\\&quot;-1\\&quot; data-restore-tabindex=\\&quot;null\\&quot;>&quot;}">S</div>', '<div data-state="{&quot;html&quot;:&quot;<a tabindex=\\&quot;-1\\&quot; data-restore-tabindex=\\&quot;null\\&quot;>&quot;}">S</div>' ],
] )( 'rests %s with its own tabindex', ( _, captured, expected ) => {
	expect( capture.canonicalizeHtml!( captured ) ).toBe( expected );
} );
