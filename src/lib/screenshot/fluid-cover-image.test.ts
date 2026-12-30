import { expect } from 'vitest';
import { it } from '../../../test/browser.js';

import { learnAndApplyFluidGeometry } from './fluid-capture.js';

it( 'keeps a script-cropped cover image centred at widths other than the captured one', { timeout: 60_000 }, async ( { newPage } ) => {
	const page = await newPage( { viewport: { width: 1440, height: 900 } } );
	const image = `data:image/svg+xml,${ encodeURIComponent( '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"/>' ) }`;
	await page.setContent( `<style>body{margin:0}figure{position:relative;margin:0;height:500px;overflow:hidden}</style>
		<figure><img src="${ image }"></figure>
		<script>const cover=()=>{const box=document.querySelector('figure'),scale=Math.max(box.clientWidth/1200,500/800),width=Math.round(1200*scale),height=Math.round(800*scale);
			document.querySelector('img').style.cssText='position:relative;width:'+width+'px;height:'+height+'px;left:'+(box.clientWidth-width)/2+'px;top:'+(500-height)/2+'px'};
			addEventListener('resize',cover);cover();</script>` );
	await learnAndApplyFluidGeometry( page, { settleMs: 10 } );
	const captured = await page.content();
	await page.setContent( captured.replace( /<script>[\s\S]*?<\/script>/g, '' ) );
	for ( const width of [ 390, 768, 1100, 1440 ] ) {
		await page.setViewportSize( { width, height: 900 } );
		const crop = await page.locator( 'img' ).evaluate( element => {
			const box = element.getBoundingClientRect();
			return { left: box.left, right: innerWidth - box.right, top: box.top, bottom: 500 - box.bottom };
		} );
		expect( Math.abs( crop.left - crop.right ), `horizontal crop at ${ width }` ).toBeLessThan( 4 );
		expect( Math.abs( crop.top - crop.bottom ), `vertical crop at ${ width }` ).toBeLessThan( 4 );
	}
} );
