import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';
import { resolveInteractionComponents, type ComponentPage } from './captured-interactions.js';
import type { InteractionStatesReport } from './screenshot/interaction-capture.js';
import { readResolvedPage } from './site-includes.js';

const ITEMS = 10;
// #401, reduced from a Squarespace page. Each button names a sibling panel whose
// height its script animates. The first panel opens just below the desktop fold.
// Beside the list, a decorated heading redraws whenever any attribute on it
// changes, as Squarespace's text shapes do: capture must not keep it drawing.
const source = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Accordion</title><style>
body{margin:0}#lead{height:845px}#shape{position:absolute;top:20px;left:20px}ul{list-style:none;margin:0;padding:0}p{margin:0}button{display:block;height:46px;width:100%}
.panel{display:none;overflow:hidden;transition:height .3s}.panel.open{display:block}.panel p{padding:20px}
</style></head><body><main><div id="lead"><h1 id="shape"><span>Windows</span></h1><div id="fitted">Fitted by script</div></div><ul>
${ Array.from( { length: ITEMS }, ( _, index ) => `<li><button id="button-${ index }" aria-expanded="false" aria-controls="panel-${ index }">Question ${ index }</button><div class="panel" id="panel-${ index }" role="region" aria-labelledby="button-${ index }"><div><p>Answer ${ index }</p></div></div></li>` ).join( '' ) }
</ul></main><script>
const fit=()=>{document.getElementById('fitted').style.width=innerWidth/2+'px';};fit();addEventListener('resize',fit);
const shape=document.getElementById('shape');
new MutationObserver(()=>requestAnimationFrame(()=>{const text=shape.firstElementChild;text.style.transform='none';text.style.removeProperty('transform');})).observe(shape,{attributes:true});
for(const button of document.querySelectorAll('button'))button.onclick=()=>{
	const panel=document.getElementById(button.getAttribute('aria-controls')),open=button.getAttribute('aria-expanded')!=='true';
	button.setAttribute('aria-expanded',String(open));
	if(open){panel.classList.add('open');panel.style.height='0px';panel.offsetHeight;panel.style.height=panel.scrollHeight+'px';}
	else{panel.style.height=panel.scrollHeight+'px';panel.offsetHeight;panel.style.height='0px';}
	panel.ontransitionend=()=>{panel.ontransitionend=null;if(!open)panel.classList.remove('open');panel.style.height='';};
};
</script></body></html>`;

// One public pipeline pass with fluid learning, about 60 seconds.
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'captures every item of a long animated accordion, and each opens and closes in the copy', async ( { serve, newPage } ) => {
	const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
	const root = mkdtempSync( join( parent, 'accordion-list-' ) );
	let copy: string | undefined;
	const { origin } = await serve( ( request, response ) => {
		if ( request.url !== '/' ) { response.statusCode = 404; response.end(); return; }
		response.setHeader( 'Content-Type', 'text/html' ); response.end( copy ?? source );
	} );
	const url = `${ origin }/`;
	try {
		const result = await captureWebsite( { url, outputDir: root, captureImages: false, trustedOrigins: [ url ] }, {
			findAdapter: () => ( { id: 'accordion-fixture', detect: () => true, discover: async () => ( { urls: [ { url } ] } ) } ),
		} );
		expect( result.summary.routesFailed ).toBe( 0 );
		const evidence = resolveInteractionComponents( JSON.parse( readFileSync( join( root, 'interaction-states.json' ), 'utf8' ) ) as { pages: Array< Omit< InteractionStatesReport, 'components' > & ComponentPage > } );
		const report = evidence.pages.find( page => page.sourceUrl === url )!;
		expect( report.coverage ).not.toBe( 'partial' );
		expect( report.components!.map( node => [ node.selector, node.status, node.reason, node.transitions.map( edge => edge.to ) ] ) ).toEqual(
			Array.from( { length: ITEMS }, ( _, index ) => [ `#button-${ index }`, 'captured', undefined, [ 'open', 'closed' ] ] ) );

		copy = readResolvedPage( join( root, 'website' ), join( root, 'website/index.html' ) );
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.goto( url );
		for ( let index = 0; index < ITEMS; index++ ) {
			const button = page.locator( `#button-${ index }` );
			const answer = page.getByText( `Answer ${ index }`, { exact: true } );
			expect( await answer.isVisible() ).toBe( false );
			await button.click();
			await answer.waitFor( { state: 'visible', timeout: 5_000 } );
			expect( await button.getAttribute( 'aria-expanded' ) ).toBe( 'true' );
			await button.click();
			await answer.waitFor( { state: 'hidden', timeout: 5_000 } );
			expect( await button.getAttribute( 'aria-expanded' ) ).toBe( 'false' );
		}
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 240_000 );
