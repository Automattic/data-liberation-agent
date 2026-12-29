import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// A reference is frozen in one install of the client and compared in another.
// A version range lets each install bring its own Chromium, whose text layout
// differs, and an unchanged copy then fails.
it( 'installs the same browser with every copy of one client version', () => {
	const read = ( file: string ) => JSON.parse( readFileSync( file, 'utf8' ) );
	const { dependencies } = read( 'package.json' );
	expect( dependencies.playwright ).toBe( read( 'package-lock.json' ).packages[ 'node_modules/playwright' ].version );
} );
