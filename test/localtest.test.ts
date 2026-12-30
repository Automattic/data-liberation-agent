import { execFile } from 'node:child_process';
import dns, { promises } from 'node:dns';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { launchChromium } from '../src/lib/browser-kit/browser-kit.js';
import { it } from './browser.js';

// The public record also answers ::1, so an unmapped lookup cannot pass here.
const loopback = [ { address: '127.0.0.1', family: 4 } ];

it( 'maps localtest.me in Node and in Node child processes', async () => {
	for ( const host of [ 'localtest.me', 'app.localtest.me' ] ) {
		expect( await promises.lookup( host, { all: true } ) ).toEqual( loopback );
		expect( await promisify( dns.lookup )( host, { all: true } ) ).toEqual( loopback );
	}
	const { stdout } = await promisify( execFile )( process.execPath, [
		'-e', 'require("node:dns").lookup("app.localtest.me", { all: true }, (error, found) => console.log(JSON.stringify(found)))',
	] );
	expect( JSON.parse( stdout ) ).toEqual( loopback );
} );

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'maps localtest.me in Chromium launched by a test and by production code', async ( { browser } ) => {
	const production = await launchChromium();
	try {
		for ( const launched of [ browser, production ] ) {
			const session = await launched.newBrowserCDPSession();
			const { commandLine } = await session.send( 'SystemInfo.getInfo' );
			expect( commandLine ).toContain( 'MAP localtest.me 127.0.0.1, MAP *.localtest.me 127.0.0.1' );
		}
	} finally {
		await production.close();
	}
} );
