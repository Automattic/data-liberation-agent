import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { createSourceContext } from './source-identity.js';

it( 'rejects calls in flight when the renderer dies, and keeps the context usable', async () => {
	const browser = await chromium.launch();
	try {
		const context = await createSourceContext( browser );
		const page = await context.newPage();
		const cdp = await context.newCDPSession( page );
		const never = page.evaluate( () => ( window as unknown as { never: Promise< void > } ).never = new Promise( () => {} ) );
		const settled = expect( never ).rejects.toThrow( /crashed|closed/ );
		void cdp.send( 'Page.crash' ).catch( () => {} );
		await settled;
		expect( await ( await context.newPage() ).evaluate( () => 1 + 1 ) ).toBe( 2 );
	} finally {
		await browser.close();
	}
}, 20_000 );
