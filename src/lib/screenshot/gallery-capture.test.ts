import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium as playwrightChromium } from 'playwright';
import { expect } from 'vitest';
import { it, test } from '../../../test/browser.js';
import { captureGalleries, markGalleryRoots } from './gallery-capture.js';
import { captureTriggeredDialogs } from './interaction-capture.js';
import { wireCapturedGalleries } from '../static-galleries.js';
import { wireCapturedDialogs } from '../static-dialogs.js';
import { captureScreenshots } from './screenshotter.js';
import { exportWebsiteCapture } from '../capture-export.js';

// Neutral reproduction: unrelated step images and arrow-only slider controls.
const pageWrapperFixture = `<!doctype html><html><body><div class="page-content">
<section><h2>How it works</h2><ol><li><img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2220%22 height=%2220%22/%3E">Choose</li><li><img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2220%22 height=%2220%22/%3E">Start</li></ol></section>
<section><h2>Stories</h2><div class="slider"><span class="prev" style="display:inline-block;width:20px;height:20px"></span><span class="next" style="display:inline-block;width:20px;height:20px"></span></div></section>
</div></body></html>`;

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))('bounds gallery roots and restores authored identity after failed capture', async ({ newPage }) => {
	const page = await newPage();
	await page.setContent(pageWrapperFixture);
	expect(await markGalleryRoots(page)).toEqual([]);
	expect(await page.locator('.page-content').getAttribute('id')).toBeNull();
	// A local candidate whose images cannot decode fails capture.
	// Include an empty authored id to prove exact restoration, not just deletion.
	await page.setContent('<div id=""><img src="data:image/png,broken"><img src="data:image/png,broken"><span class="prev"></span><span class="next"></span></div>');
	expect(await markGalleryRoots(page)).toHaveLength(1);
	const states = await captureGalleries(page);
	expect(states[0]?.error).toContain('No single decoded');
	expect(await page.locator('body > div').getAttribute('id')).toBe('');
	expect(await page.content()).not.toContain('data-blocks-engine-capture-gallery-');
	await page.close();
}, 15_000);

// One real capture/export pass; expected wall time about 5 seconds.
it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))('exports the neutral stepped-list and arrow-only slider without gallery identity', async ({ serve }) => {
	const parent = join(process.cwd(), '.tmp-test');
	mkdirSync(parent, { recursive: true });
	const outputDir = mkdtempSync(join(parent, 'gallery-wrapper-'));
	const { server } = await serve((_, response) => { response.writeHead(200, { 'Content-Type': 'text/html' }); response.end(pageWrapperFixture); });

	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
	try {
		await captureScreenshots({ urls: [url], outputDir, concurrency: 1, settleMs: 100, viewports: [{ id: 'desktop', width: 1440, height: 900 }] });
		exportWebsiteCapture({ outputDir, sourceUrl: url, platform: 'default', summary: {}, failures: [] });
		const html = readFileSync(join(outputDir, 'website/index.html'), 'utf8');
		expect(html).toContain('How it works');
		expect(html).toContain('Stories');
		expect(html).not.toContain('data-blocks-engine-capture-gallery-');
	} finally {

		rmSync(outputDir, { recursive: true, force: true });
	}
}, 90_000);

// One browser page, no probing or navigation; expected wall time under a second.
it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))('wires phone gallery frames only into the document marked at the phone capture width', async ({ newPage }) => {
	const page = await newPage();
	const documents: string[] = [];
	for (const width of [1440, 402]) {
		await page.setViewportSize({ width, height: 900 });
		await page.setContent(`<section id="gallery"><div class="stage"><img src="original-${width}.png"><img src="other.png"></div><button aria-label="Previous image">Previous</button><button aria-label="Next image">Next</button></section>`);
		expect(await markGalleryRoots(page)).toEqual(['#gallery']);
		documents.push(`<div data-device="${width}">${await page.locator('body').innerHTML()}</div>`);
	}
	const states: import('./interaction-capture.js').CapturedDialogInteraction[] = [{
		kind: 'gallery', status: 'no-dialog',
		trigger: { selector: '#gallery', tag: 'section', ariaHaspopup: '', dataBindings: {} },
		gallery: { inline: {
			selector: '#gallery', stage: '.stage', next: '[aria-label="Next image"]', previous: '[aria-label="Previous image"]',
			viewport: { width: 402, height: 900 }, order: ['phone-0', 'phone-1'], initial: 0,
			frames: [0, 1].map(index => ({ key: `phone-${index}`, html: `<div><img src="phone-${index}.png"></div>`, text: [] })),
			coverage: 'complete', restoration: 'verified', autoplay: 'unmeasured',
		} },
	}];
	await page.setContent(wireCapturedGalleries(documents.join(''), states));
	expect(await page.locator('[data-device="1440"] .stage').innerHTML()).toBe('<img src="original-1440.png"><img src="other.png">');
	expect(await page.locator('[data-device="1440"] [data-blocks-engine-capture-gallery]').count()).toBe(0);
	expect(await page.locator('[data-device="402"] [data-blocks-engine-capture-gallery-frame]').count()).toBe(2);
	expect(await page.locator('[data-device="402"] .stage img').first().getAttribute('src')).toBe('phone-0.png');
	await page.close();
});

const image = (index: number, full = false) =>
	'data:image/svg+xml,' +
	encodeURIComponent(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${full ? 800 : 200}" height="200"><rect width="100%" height="100%" fill="${['red', 'green', 'blue'][index]}"/><text x="20" y="50">${index}</text></svg>`,
	);
const fixture = `<!doctype html><html><head><style>
.frame{display:none;width:100%}.frame.chosen{display:block}img{width:100%;height:200px;object-fit:contain}#gallery{transform:translateZ(0)}
#overlay{display:block;visibility:hidden;position:fixed;inset:0;background:black;z-index:100}#overlay.visible{visibility:visible}#overlay img{height:60vh}#overlay .frame.chosen{display:block!important}button,[role=button],[role=img]{cursor:pointer}#stage{width:100%}
</style></head><body><section id="gallery"><h2>Pictures</h2><div aria-label="Image gallery carousel"><div id="stage">${[0, 1, 2].map((i) => `<div class="frame ${i === 0 ? 'chosen' : ''}"><div role="img" data-src="${image(i, true)}"><img src="${image(i)}"></div></div>`).join('')}</div></div><div role="button" aria-label="Previous image">Previous</div><div role="button" aria-label="Next image">Next</div><span id="count">1 / 3</span></section>
<div id="overlay"><div id="large">${[0, 1, 2].map((i) => `<div class="frame ${i === 0 ? 'chosen' : ''}"><img src="${image(i, true)}"></div>`).join('')}</div><button aria-label="Previous slide">Previous</button><button aria-label="Next slide">Next</button><button aria-label="Close gallery">Close</button><span id="large-count">1 / 3</span></div>
<script>let current=0,large=0;function show(scope,index,counter){scope.querySelectorAll('.frame').forEach((node,i)=>node.classList.toggle('chosen',i===index));document.getElementById(counter).textContent=(index+1)+' / 3';}
document.querySelector('[aria-label="Next image"]').onclick=()=>{current=(current+1)%3;show(document.getElementById('stage'),current,'count');};document.querySelector('[aria-label="Previous image"]').onclick=()=>{current=(current+2)%3;show(document.getElementById('stage'),current,'count');};
document.querySelectorAll('#stage [role=img]').forEach((node,i)=>node.onclick=()=>{large=i;show(document.getElementById('large'),large,'large-count');document.getElementById('overlay').classList.add('visible');});
document.querySelector('[aria-label="Next slide"]').onclick=()=>{large=(large+1)%3;show(document.getElementById('large'),large,'large-count');};document.querySelector('[aria-label="Previous slide"]').onclick=()=>{large=(large+2)%3;show(document.getElementById('large'),large,'large-count');};document.querySelector('[aria-label="Close gallery"]').onclick=()=>document.getElementById('overlay').classList.remove('visible');</script></body></html>`;

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))(
	'restores the same source nodes and nested scrollport pose after an offscreen gallery drive', async ({ newPage }) => {
		const page = await newPage({viewport:{width:1440,height:900}});
		await page.setContent(fixture.replace('<section id="gallery">','<div id="scrollport" style="height:450px;overflow:auto"><div style="height:900px"></div><section id="gallery">').replace('</section>','</section></div>'));
		const scrollport = await page.locator('#scrollport').elementHandle();
		const before = await scrollport!.evaluate(node=>({x:node.scrollLeft,y:node.scrollTop,style:node.getAttribute('style')}));
		const viewport = page.viewportSize();
		const states = await captureGalleries(page);
		expect(states[0],JSON.stringify(states[0])).toMatchObject({status:'captured',gallery:{viewportRestoration:'verified',closed:true}});
		expect(await scrollport!.evaluate(node=>({x:node.scrollLeft,y:node.scrollTop,style:node.getAttribute('style')}))).toEqual(before);
		expect(await scrollport!.evaluate(node=>node===document.getElementById('scrollport'))).toBe(true);
		expect(page.viewportSize()).toEqual(viewport);
	}, 20_000,
);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))(
	'waits for an initialized lightbox stage to materialize before proving its complete cycle', async ({ newPage }) => {
		const page = await newPage({viewport:{width:1440,height:900}});
		await page.setContent(fixture
			.replace('<script>', '<script>const deferred=[...document.querySelectorAll("#large .frame")].slice(1);deferred.forEach(node=>node.remove());')
			.replace("document.getElementById('overlay').classList.add('visible');", "document.getElementById('overlay').classList.add('visible');setTimeout(()=>{deferred.forEach(node=>document.getElementById('large').append(node));show(document.getElementById('large'),large,'large-count')},600);")
			.replace('</style>', 'html{scroll-behavior:smooth}#large{overflow:auto;max-height:65vh}#overlay button{position:fixed;top:70vh}#overlay [aria-label="Previous slide"]{left:20px}#overlay [aria-label="Next slide"]{right:20px}#overlay [aria-label="Close gallery"]{top:20px;right:20px}</style>'));
		const root = await page.locator('#overlay').elementHandle();
		const stage = await page.locator('#large').elementHandle();
		const states = await captureGalleries(page);
		expect(states[0],JSON.stringify(states[0])).toMatchObject({status:'captured',gallery:{inline:{coverage:'complete'},lightbox:{coverage:'complete',restoration:'verified'},closed:true,selection:[0,1,2],viewportRestoration:'verified'}});
		expect(await root!.evaluate(node=>node===document.getElementById('overlay'))).toBe(true);
		expect(await stage!.evaluate(node=>node===document.getElementById('large'))).toBe(true);
	}, 20_000,
);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))(
	'keeps a decoded mobile modal without directional controls as observed incomplete evidence', async ({ newPage }) => {
		const page = await newPage({hasTouch:true,isMobile:true,viewport:{width:402,height:681}});
		await page.setContent(fixture.replace('<div id="overlay">','<div id="overlay" role="dialog" aria-modal="true">')
			.replace('aria-label="Next slide"','data-mobile-direction="next" style="display:none"')
			.replace('aria-label="Previous slide"','data-mobile-direction="previous" style="display:none"')
			.replace('aria-label="Close gallery"','data-mobile-direction="close" style="display:none"')
			.replaceAll('[aria-label="Next slide"]','[data-mobile-direction="next"]')
			.replaceAll('[aria-label="Previous slide"]','[data-mobile-direction="previous"]')
			.replaceAll('[aria-label="Close gallery"]','[data-mobile-direction="close"]')
			.replace('<script>', '<script>document.addEventListener("keydown",event=>{if(event.key==="Escape")document.getElementById("overlay").classList.remove("visible")});'));
		const states = await captureGalleries(page);
		expect(states[0]).toMatchObject({status:'observed-incomplete',dialog:{ariaModal:true,htmlTruncated:false},gallery:{inline:{coverage:'complete'},closed:true}});
		expect(states[0]?.dialog?.html).toContain('id="overlay"');
		expect(states[0]?.error).toContain('directional');
		expect(states[0]?.gallery?.lightbox?.coverage).not.toBe('complete');
	}, 20_000,
);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))(
	'retains a decoded lightbox cycle when its inverse control starts outside the viewport', async ({ newPage }) => {
		const page = await newPage({viewport:{width:1440,height:900}});
		await page.setContent(fixture.replace("large=(large+1)%3;show", "document.querySelector('[aria-label=\"Previous slide\"]').style.cssText='position:fixed;top:-200vh';large=(large+1)%3;show"));
		const states = await captureGalleries(page);
		expect(states[0]).toMatchObject({status:'captured',gallery:{inline:{coverage:'complete'},lightbox:{coverage:'complete',restoration:'verified'},closed:true},dialog:{htmlTruncated:false}});
		expect(wireCapturedDialogs(fixture,states)).toContain('data-blocks-engine-capture-dialog-panel');
	}, 20_000,
);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))('captures a bounded src-swap cycle in order', async ({ newPage }) => {

	{
		const page = await newPage();
		const colors = ['red', 'green', 'blue'];
		await page.setContent(`<!doctype html><section id="swap"><div aria-label="Image gallery carousel"><div id="stage">${colors.slice(0, 3).map((_, i) => `<img src="data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><rect width="30" height="30" fill="${colors[i]}"/></svg>`)}">`).join('')}</div></div><button aria-label="Previous picture">Previous</button><button aria-label="Next picture">Next</button></section><script>let n=0;const urls=[...document.querySelectorAll('#stage img')].map(x=>x.src);function update(){document.querySelectorAll('#stage img').forEach((x,i)=>x.src=urls[(n+i)%3])}document.querySelector('[aria-label="Next picture"]').onclick=()=>{n=(n+1)%3;update()};document.querySelector('[aria-label="Previous picture"]').onclick=()=>{n=(n+2)%3;update()}</script>`);
		const states = await captureGalleries(page);
		expect(states[0]?.gallery?.inline.coverage).toBe('complete');
		expect(states[0]?.gallery?.inline.frames).toHaveLength(3);
	}
}, 60_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))('rejects a src-swap cycle that skips the same frame in both directions', async ({ newPage }) => {

	{
		const page = await newPage();
		const colors = ['red', 'green', 'blue', 'yellow'];
		await page.setContent(`<!doctype html><section id="swap"><div aria-label="Image gallery carousel"><div id="stage">${colors.map((color, i) => `<img src="data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><rect width="30" height="30" fill="${color}"/></svg>`)}">`).join('')}</div></div><button aria-label="Previous picture">Previous</button><button aria-label="Next picture">Next</button></section><script>
		let n=0;const urls=[...document.querySelectorAll('#stage img')].map(x=>x.src);function update(){document.querySelectorAll('#stage img').forEach((x,i)=>x.src=urls[(n+i)%4])}
		document.querySelector('[aria-label="Next picture"]').onclick=()=>{n=(n+2)%4;update()};document.querySelector('[aria-label="Previous picture"]').onclick=()=>{n=(n+2)%4;update()};</script>`);
		const gallery = (await captureGalleries(page))[0]?.gallery?.inline;
		expect(gallery).toMatchObject({ coverage: 'partial', restoration: 'unverified', failure: 'Adjacent src-swap frames do not preserve overlapping slot continuity' });
		expect(gallery?.frames).toHaveLength(2);
	}
}, 60_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))('retries gallery actions ignored during the source transition lock', async ({ newPage }) => {

	{
		const page = await newPage();
		await page.setContent(`<!doctype html><section id="locked"><div id="stage">${[0,1,2,3,4].map(i => `<img width="80" height="80" src="${image(i)}">`).join('')}</div><button aria-label="Previous picture">Previous</button><button aria-label="Next picture">Next</button></section><script>
		let index=0,locked=false;const urls=Array.from(document.querySelectorAll('#stage img'),img=>img.src);
		function change(dir){if(locked)return;locked=true;index=(index+dir+5)%5;setTimeout(()=>{document.querySelectorAll('#stage img').forEach((img,slot)=>img.src=urls[(index+slot)%5]);setTimeout(()=>locked=false,300);},150);}
		document.querySelector('[aria-label="Next picture"]').onclick=()=>change(1);document.querySelector('[aria-label="Previous picture"]').onclick=()=>change(-1);
		</script>`);
		const states = await captureGalleries(page);
		expect(states[0]?.gallery?.inline).toMatchObject({ coverage: 'complete', restoration: 'verified' });
		expect(states[0]?.gallery?.inline.frames).toHaveLength(5);
	}
}, 90_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))('does not retry a click whose gallery mutation is delayed', async ({ newPage }) => {

	{
		const page = await newPage();
		await page.setContent(`<!doctype html><section id="delayed"><div id="stage">${[0,1,2].map(i => `<img width="80" height="80" src="${image(i)}">`).join('')}</div><button aria-label="Previous picture">Previous</button><button aria-label="Next picture">Next</button></section><script>
		let index=0;const urls=Array.from(document.querySelectorAll('#stage img'),img=>img.src);
		function change(dir){setTimeout(()=>{index=(index+dir+3)%3;document.querySelectorAll('#stage img').forEach((img,slot)=>img.src=urls[(index+slot)%3])},600)}
		document.querySelector('[aria-label="Next picture"]').onclick=()=>change(1);document.querySelector('[aria-label="Previous picture"]').onclick=()=>change(-1);
		</script>`);
		const states = await captureGalleries(page);
		expect(states[0]?.gallery?.inline).toMatchObject({ coverage: 'complete', restoration: 'verified' });
		expect(states[0]?.gallery?.inline.frames).toHaveLength(3);
	}
}, 90_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))(
	'proves a three-frame directional cycle in at most 2N+1 clicks', async ({ newPage }) => {

		{
			const page = await newPage();
			await page.setContent(fixture.replace("document.getElementById('overlay').classList.add('visible');", ''));
			await page.evaluate(() => {
				(globalThis as typeof globalThis & { galleryClicks?: number }).galleryClicks = 0;
				document.querySelectorAll('#gallery button,#gallery [role="button"]').forEach(control =>
					control.addEventListener('click', () => {
						(globalThis as typeof globalThis & { galleryClicks?: number }).galleryClicks!++;
					}, true),
				);
			});
			const states = await captureGalleries(page);
		expect(states[0]?.gallery?.inline).toMatchObject({ coverage: 'complete', restoration: 'verified' });
		expect(states[0]?.gallery?.inline.frames).toHaveLength(3);
			expect(await page.evaluate(() => (globalThis as typeof globalThis & { galleryClicks?: number }).galleryClicks)).toBeLessThanOrEqual(7);
		}
	}, 30_000,
);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))(
	'replays observed cycles and image-opened galleries offline at phone, tablet and desktop widths',
	async ({ newPage }) => {

		{
			for (const width of [390, 768, 1440]) {
				const page = await newPage({ viewport: { width, height: 900 } });
				await page.setContent(fixture);
				const baseline = await page.content();
				const states = await captureGalleries(page);
				expect(states).toHaveLength(1);
				expect(states[0]).toMatchObject({
					status: 'captured',
					gallery: {
						inline: { coverage: 'complete', restoration: 'verified' },
						lightbox: { coverage: 'complete', restoration: 'verified' },
						closed: true,
					},
				});
				expect(states[0]!.gallery!.inline.frames).toHaveLength(3);
				const portable = wireCapturedDialogs(
					baseline.replace(/<script>[\s\S]*?<\/script>/g, ''),
					states,
				);
				const offline = await newPage({ viewport: { width, height: 900 } });
				await offline.route('**/*', (route) => route.abort());
				await offline.setContent(portable);
				expect(await offline.locator('#stage img').count()).toBe(3);
				expect(await offline.locator('[data-blocks-engine-capture-dialog-panel] img').count()).toBe(3);
				for (const expected of ['2 / 3', '3 / 3', '1 / 3']) {
					await offline.getByRole('button', { name: 'Next image', exact: true }).click();
					expect(await offline.locator('#count').textContent()).toBe(expected);
					expect(await offline.locator('#stage img:visible').count()).toBe(1);
					expect(await offline.locator('#stage img:visible').getAttribute('src')).toBe(image(Number(expected[0])-1));
				}
				await offline.getByRole('button', { name: 'Previous image', exact: true }).click();
				expect(await offline.locator('#count').textContent()).toBe('3 / 3');
				await offline.locator('#stage img:visible').click();
				expect(await offline.locator('[data-blocks-engine-capture-dialog-panel]').isVisible()).toBe(true);
				expect(await offline.locator('[data-blocks-engine-capture-dialog-panel]').evaluate(el=>{const rect=el.getBoundingClientRect();return {x:rect.x,y:rect.y,width:rect.width,height:rect.height};})).toEqual({x:0,y:0,width,height:900});
				expect(await offline.locator('#large-count').textContent()).toBe('3 / 3');
				expect(await offline.locator('[data-blocks-engine-capture-dialog-panel] img:visible').count()).toBe(1);
				await offline.getByRole('button', { name: 'Next slide', exact: true }).click();
				expect(await offline.locator('#large-count').textContent()).toBe('1 / 3');
				expect(await offline.locator('[data-blocks-engine-capture-dialog-panel] img:visible').count()).toBe(1);
				expect(await offline.locator('[data-blocks-engine-capture-dialog-panel] img:visible').getAttribute('src')).toBe(image(0,true));
				await offline.getByRole('button', { name: 'Previous slide', exact: true }).click();
				expect(await offline.locator('#large-count').textContent()).toBe('3 / 3');
				await offline.getByRole('button', { name: 'Close gallery', exact: true }).click();
				expect(await offline.locator('[data-blocks-engine-capture-dialog-panel]').isVisible()).toBe(false);
				await page.close();
				await offline.close();
			}
		}
	},
	60_000,
);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))(
	'keeps a non-invertible directional action as partial evidence and emits no gallery runtime',
	async ({ newPage }) => {

		{
			const page = await newPage();
			await page.setContent(fixture.replace('current=(current+2)%3', 'current=(current+1)%3'));
			const baseline = await page.content();
			const states = await captureGalleries(page);
			expect(states[0]).toMatchObject({
				status: 'no-dialog',
				gallery: { inline: { coverage: 'partial', restoration: 'unverified' } },
			});
			expect(
				wireCapturedDialogs(baseline.replace(/<script>[\s\S]*?<\/script>/g, ''), states),
			).not.toContain('data-blocks-engine-capture-gallery-runtime');
		}
	},
	30_000,
);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))('waits for a delayed rendered initial frame without inventing its identity',async({ newPage })=>{

	{
		const page=await newPage();
		await page.setContent(fixture.replace('<script>','<script>document.querySelector("#stage .chosen").classList.remove("chosen");setTimeout(()=>document.querySelector("#stage .frame").classList.add("chosen"),350);'));
		const states=await captureGalleries(page);
		expect(states[0]).toMatchObject({status:'captured',gallery:{inline:{initial:0,coverage:'complete',restoration:'verified'}}});
	}
},15_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS)||!existsSync(playwrightChromium.executablePath()))('retains gallery evidence through real dual-viewport capture, export and offline replay',async({ serve, newPage })=>{
	const parent=join(process.cwd(),'.tmp-test');mkdirSync(parent,{recursive:true});
	const outputDir=mkdtempSync(join(parent,'gallery-pipeline-'));
	const { server } = await serve((_,response)=>{response.writeHead(200,{'Content-Type':'text/html'});response.end(fixture);});

	const url=`http://127.0.0.1:${(server.address() as {port:number}).port}/`;

	try{
		await captureScreenshots({urls:[url],outputDir,concurrency:1,settleMs:100,captureImages:true,beforeSerialize:async page=>{await page.evaluate(()=>{(document.querySelector('[aria-label="Next image"]') as HTMLElement).click();});},viewports:[{id:'desktop',width:1440,height:900},{id:'mobile',width:390,height:900}]});
		const manifest=JSON.parse(readFileSync(join(outputDir,'screenshots','manifest.json'),'utf8'));
		const galleries=manifest.entries[url].interactions.states.filter((state:{kind:string})=>state.kind==='gallery');
		expect(galleries).toHaveLength(2);
		expect(galleries[0]).toMatchObject({status:'captured',gallery:{inline:{coverage:'complete',initial:1},lightbox:{coverage:'complete'},closed:true}});
		exportWebsiteCapture({outputDir,sourceUrl:url,platform:'default',summary:{},failures:[]});
		const portable=readFileSync(join(outputDir,'website','index.html'),'utf8');
		for(const width of [390,768,1440]){
			const page=await newPage({viewport:{width,height:900}});
			await page.route('**/*',route=>route.abort());await page.setContent(portable);
			await page.getByRole('button',{name:'Next image',exact:true}).click();
			expect(await page.locator('#count').textContent()).toBe('3 / 3');
			await page.locator('#stage img:visible').click();
			expect(await page.locator('[data-blocks-engine-capture-dialog-panel]').isVisible()).toBe(true);
			await page.getByRole('button',{name:'Next slide',exact:true}).click();
			expect(await page.locator('#large-count').textContent()).toBe('1 / 3');
			await page.getByRole('button',{name:'Close gallery',exact:true}).click();
			expect(await page.locator('[data-blocks-engine-capture-dialog-panel]').isVisible()).toBe(false);
			await page.close();
		}
	}finally{rmSync(outputDir,{recursive:true,force:true});}
},180_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))(
	'retains decoded responsive inline cycles when no lightbox opens', async ({ newPage }) => {

		{
			const page = await newPage({viewport:{width:390,height:900}});
			const responsive = fixture.replace(/<img src="([^"]+)"/g, '<img src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=" srcset="$1 1x"')
				.replace("document.getElementById('overlay').classList.add('visible');", '');
			await page.setContent(responsive);
			const baseline = await page.content();
			const states = await captureGalleries(page);
			expect(states[0]).toMatchObject({status:'no-dialog',gallery:{inline:{coverage:'complete',restoration:'verified'}}});
			const html = wireCapturedDialogs(baseline.replace(/<script>[\s\S]*?<\/script>/g,''), states);
			await page.setContent(html);
			for(const ordinal of [2,3,1]) {
				await page.getByRole('button',{name:'Next image',exact:true}).click();
				expect(await page.locator('#count').textContent()).toBe(`${ordinal} / 3`);
				expect(await page.locator('#stage img:visible').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(200);
			}
			expect(wireCapturedDialogs(html,states).match(/data-blocks-engine-capture-gallery-runtime/g)).toHaveLength(1);
		}
	}, 20_000,
);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))(
	'does not follow slide links to other documents while probing for a lightbox', async ({ newPage }) => {

		{
			const page = await newPage({ viewport: { width: 1440, height: 900 } });
			// Each slide image sits inside a plain link to another document, the
			// album-carousel markup; the page handles no click of its own.
			await page.setContent(`<!doctype html><html><head><base href="https://albums.test/"><style>
.frame{display:none;width:100%}.frame.chosen{display:block}img{width:100%;height:200px;object-fit:contain}
</style></head><body><section id="gallery"><div aria-label="Image gallery carousel"><div id="stage">${[0, 1, 2].map((i) => `<div class="frame ${i === 0 ? 'chosen' : ''}"><a href="/album-${i}"><div role="img" data-src="${image(i, true)}"><img src="${image(i)}"></div></a></div>`).join('')}</div></div><button aria-label="Previous image">Previous</button><button aria-label="Next image">Next</button></section>
<script>let current=0;function show(index){document.querySelectorAll('#stage .frame').forEach((node,i)=>node.classList.toggle('chosen',i===index));}
document.querySelector('[aria-label="Next image"]').onclick=()=>{current=(current+1)%3;show(current);};document.querySelector('[aria-label="Previous image"]').onclick=()=>{current=(current+2)%3;show(current);};</script></body></html>`);
			const navigations: string[] = [];
			page.on('request', (request) => {
				if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations.push(request.url());
			});
			await page.route('**/*', (route) => route.abort());
			const states = await captureGalleries(page);
			expect(states[0], JSON.stringify(states[0]).slice(0, 2000)).toMatchObject({ status: 'no-dialog', gallery: { inline: { coverage: 'complete', restoration: 'verified' } } });
			expect(states[0]?.gallery?.inline.frames).toHaveLength(3);
			expect(states[0]?.dialog).toBeUndefined();
			expect(navigations, JSON.stringify(navigations)).toEqual([]);
		}
	}, 30_000,
);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))('activates an image-opened lightbox through the source touch contract',async({ newPage })=>{

	{
		const page=await newPage({hasTouch:true,isMobile:true,viewport:{width:390,height:900}});
		await page.setContent(fixture.replace('node.onclick=()=>{large=i;', "node.addEventListener('touchend',()=>{large=i;").replace("document.getElementById('overlay').classList.add('visible');});", "document.getElementById('overlay').classList.add('visible');}));"));
		expect(await captureGalleries(page)).toMatchObject([{status:'captured',gallery:{closed:true,selection:[0,1,2]}}]);
	}
},20_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))(
	'takes the popup baseline after activation scrolls a nested contact container',
	async ({ newPage }) => {

		{
			const page = await newPage();
			await page.setContent(
				'<div style="height:180px;overflow:auto"><div style="height:1000px"></div><section id="contact" style="height:200px"><h2>Contact</h2><button id="send" type="button">Submit</button></section></div>',
			);
			const report = await captureTriggeredDialogs(page, 'https://neutral.test/');
			expect(report.states).toEqual([
				expect.objectContaining({
					status: 'no-dialog',
					trigger: expect.objectContaining({ id: 'send' }),
				}),
			]);
		}
	},
	10_000,
);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))('captures a crossfading slideshow driven by unnamed hover-revealed icon controls', async ({ newPage }) => {

	{
		const page = await newPage({viewport:{width:1024,height:768}});
		const colors = ['red', 'green', 'blue', 'orange', 'purple', 'teal'];
		const slide = (i: number) => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="100%" height="100%" fill="${colors[i]}"/></svg>`);
		const thumbs = colors.map((_, i) => `<a class="thumb"><img width="40" height="30" src="${slide(i)}"></a>`).join('');
		await page.setContent(`<!doctype html><style>
		.show{position:relative;width:400px}.view{position:relative;height:300px}.slide{position:absolute;inset:0}.slide img{width:400px;height:300px;display:block}
		.corner{position:absolute;top:8px;right:8px;z-index:2}.corner>span{display:none}.show:hover .corner>span{display:inline-block}.ctl{display:inline-block;width:24px;height:24px;background:#000;cursor:pointer}
		</style><div class="show"><div class="view"><div class="slides"></div><div class="corner"><span><span class="ctl prev"><i></i></span></span><span><span class="ctl next"><i></i></span></span></div></div><div class="strip">${thumbs}</div></div>
		<nav><a class="next" href="/page/2"><img width="20" height="20" src="${slide(0)}"><img width="20" height="20" src="${slide(1)}"></a></nav>
		<script>
		const urls=${JSON.stringify(colors.map((_, i) => slide(i)))};const slides=document.querySelector('.slides');const nodes=[];let index=0;
		function node(i){if(!nodes[i]){const el=document.createElement('div');el.className='slide';el.style.display='none';el.innerHTML='<div class="fade" style="opacity:0"><img src="'+urls[i]+'"></div>';nodes[i]=el;slides.append(el);}return nodes[i];}
		function go(dir){const from=node(index);index=(index+dir+urls.length)%urls.length;const to=node(index);to.style.display='';let step=0;
			const tick=()=>{step++;to.firstChild.style.opacity=String(Math.min(1,step/20));from.firstChild.style.opacity=String(Math.max(0,1-step/20));if(step<20)setTimeout(tick,20);else from.style.display='none';};tick();}
		const first=node(0);first.style.display='';first.firstChild.style.opacity='1';node(1);
		document.querySelector('.ctl.next').onclick=()=>go(1);document.querySelector('.ctl.prev').onclick=()=>go(-1);
		</script>`);
		const states = await captureGalleries(page);
		expect(states, JSON.stringify(states).slice(0, 2000)).toHaveLength(1);
		const gallery = states[0]!.gallery!.inline;
		expect(gallery, gallery.failure).toMatchObject({ coverage: 'complete', restoration: 'verified', initial: 0 });
		expect(gallery.frames.map(frame => frame.key)).toEqual(colors.map((_, i) => slide(i)));
		expect(gallery.frames.every(frame => /opacity:\s*1\b/.test(frame.html))).toBe(true);
		expect(wireCapturedGalleries(await page.content(), states)).toContain('data-blocks-engine-capture-gallery-stage');
	}
}, 90_000);

// Arrows the source stops rendering at narrow widths; the stage, its thumbnail
// strip and its width-derived slide geometry remain the presented slideshow.
const narrowArrowsFixture = (() => {
	const colors = ['red', 'green', 'blue', 'orange'];
	const slide = (i: number) => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="100%" height="100%" fill="${colors[i]}"/></svg>`);
	const thumbs = colors.map((_, i) => `<a class="thumb"><img width="40" height="30" src="${slide(i)}"></a>`).join('');
	return `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>
	body{margin:0}.show{position:relative;max-width:800px;margin:auto}.view{position:relative;overflow:hidden}.slide{position:relative}.slide .fit{position:relative}.slide img{display:block}
	.corner{position:absolute;top:8px;right:8px;z-index:2}.ctl{display:inline-block;width:24px;height:24px;background:#000;cursor:pointer}
	@media (max-width:600px){.corner{display:none}}
	</style></head><body><div class="show"><div class="view"><div class="slides"></div><div class="corner"><span class="ctl prev"></span><span class="ctl next"></span></div></div><div class="strip">${thumbs}</div></div>
	<script>
	const urls=${JSON.stringify(colors.map((_, i) => slide(i)))};const slides=document.querySelector('.slides');const nodes=[];let index=0;
	function node(i){if(!nodes[i]){const el=document.createElement('div');el.className='slide';el.style.display='none';el.innerHTML='<div class="fit"><img src="'+urls[i]+'"></div>';nodes[i]=el;slides.append(el);}return nodes[i];}
	function fit(el){const width=slides.clientWidth;el.querySelector('.fit').style.width=width+'px';el.querySelector('img').style.width=width+'px';}
	function go(dir){node(index).style.display='none';index=(index+dir+urls.length)%urls.length;const to=node(index);to.style.display='';fit(to);}
	const first=node(0);first.style.display='';fit(first);node(1);
	document.querySelector('.ctl.next').onclick=()=>go(1);document.querySelector('.ctl.prev').onclick=()=>go(-1);
	document.querySelectorAll('.thumb').forEach((thumb,i)=>thumb.onclick=()=>go(i-index));
	</script></body></html>`;
})();

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))(
	'proves a slideshow at a narrow viewport whose arrows the source stops rendering', async ({ newPage }) => {
		const page = await newPage({hasTouch:true,isMobile:true,viewport:{width:402,height:800}});
		await page.setContent(narrowArrowsFixture);
		const states = await captureGalleries(page);
		const gallery = states[0]?.gallery?.inline;
		expect(gallery, gallery?.failure).toMatchObject({coverage:'complete',restoration:'verified',initial:0,viewport:{width:402},controls:'unrendered'});
		expect(gallery?.frames).toHaveLength(4);
		// Frames carry this viewport's own geometry, not another width's.
		expect(gallery?.frames.map(frame => /width: (\d+)px/.exec(frame.html)?.[1])).toEqual(['402', '402', '402', '402']);
		const html = wireCapturedGalleries((await page.content()).replace(/<script>[\s\S]*?<\/script>/g, ''), states);
		expect(html.match(/data-blocks-engine-capture-gallery-stage=""/g)).toHaveLength(1);
		expect(html.match(/data-blocks-engine-capture-gallery-frame="/g)).toHaveLength(4);
		// Next closed the cycle; the unpresented Previous edge stays unproven and unwired.
		expect(html.match(/data-blocks-engine-capture-gallery-direction="1"/g)).toHaveLength(1);
		expect(html).not.toContain('data-blocks-engine-capture-gallery-direction="-1"');
	}, 60_000,
);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS)||!existsSync(playwrightChromium.executablePath()))('records and wires each viewport\'s inline cycle through real dual-viewport capture',async ({ serve }) =>{
	const parent=join(process.cwd(),'.tmp-test');mkdirSync(parent,{recursive:true});
	const outputDir=mkdtempSync(join(parent,'gallery-narrow-'));
	const { server } = await serve((_,response)=>{response.writeHead(200,{'Content-Type':'text/html'});response.end(narrowArrowsFixture);});

	const url=`http://127.0.0.1:${(server.address() as {port:number}).port}/`;
	try{
		await captureScreenshots({urls:[url],outputDir,concurrency:1,settleMs:100,captureImages:true,viewports:[{id:'desktop',width:1440,height:900},{id:'mobile',width:390,height:900}]});
		const manifest=JSON.parse(readFileSync(join(outputDir,'screenshots','manifest.json'),'utf8'));
		const entry=manifest.entries[url];
		const galleries=entry.interactions.states.filter((state:{kind:string})=>state.kind==='gallery');
		expect(galleries.map((state:{gallery:{inline:{viewport:{width:number};coverage:string;restoration:string}}})=>[state.gallery.inline.viewport.width,state.gallery.inline.coverage,state.gallery.inline.restoration]).sort()).toEqual([[1440,'complete','verified'],[390,'complete','verified']].sort());
		for(const file of [entry.html,entry.mobileHtml].filter(Boolean)) expect(readFileSync(join(outputDir,file),'utf8')).not.toContain('data-blocks-engine-capture-gallery-stage');
		exportWebsiteCapture({outputDir,sourceUrl:url,platform:'default',summary:{},failures:[]});
		expect(readFileSync(join(outputDir,'website/index.html'),'utf8')).toContain('data-blocks-engine-capture-gallery-stage');
		expect(entry.mobileHtml ?? entry.html).toBeTruthy();
	}finally{rmSync(outputDir,{recursive:true,force:true});}
},180_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))('does not mistake a CSS transition between script writes for the script write cadence', async ({ newPage }) => {
	const page = await newPage({viewport:{width:800,height:600}});
	const colors = ['red', 'green', 'blue', 'orange'];
	const slide = (i: number) => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="100%" height="100%" fill="${colors[i]}"/></svg>`);
	// The script writes, waits for its CSS transition, then writes again: the
	// silent gap is the transition, which settle already awaits.
	await page.setContent(`<!doctype html><style>.view{position:relative;width:400px;height:300px}.slide{position:absolute;inset:0;display:none}.slide img{width:400px;height:300px;display:block}.slide .fade{transition:opacity 1200ms linear}.ctl{display:inline-block;width:24px;height:24px;background:#000;cursor:pointer}</style>
	<div class="show"><div class="view"><div class="slides">${colors.map((_, i) => `<div class="slide"${i === 0 ? ' style="display:block"' : ''}><div class="fade"><img src="${slide(i)}"></div></div>`).join('')}</div></div><span class="ctl prev"></span><span class="ctl next"></span></div>
	<script>
	const nodes=[...document.querySelectorAll('.slide')];let index=0;
	function go(dir){const from=nodes[index];index=(index+dir+nodes.length)%nodes.length;const to=nodes[index];to.style.display='block';const fade=to.querySelector('.fade');fade.style.opacity='0';from.querySelector('.fade').style.opacity='1';
		requestAnimationFrame(()=>requestAnimationFrame(()=>{fade.style.opacity='1';fade.addEventListener('transitionend',()=>{from.style.display='none';},{once:true});}));}
	document.querySelector('.ctl.next').onclick=()=>go(1);document.querySelector('.ctl.prev').onclick=()=>go(-1);
	</script>`);
	const started = Date.now();
	const gallery = (await captureGalleries(page))[0]?.gallery?.inline;
	const elapsed = Date.now() - started;
	expect(gallery, gallery?.failure).toMatchObject({coverage:'complete',restoration:'verified'});
	// 8 steps each await their ~1.2 s transition once (about 16 s in all);
	// counting the transition again as cadence adds the quiet bound to every
	// step (about 28 s).
	expect(elapsed).toBeLessThan(22_000);
}, 60_000);

// A slideshow with one slide in its document: the rest come from script data,
// it advances by itself, and only its dots can choose a slide.
it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(playwrightChromium.executablePath()))('captures an autoplaying slideshow whose only controls are pager dots', async ({ newPage }) => {
	const page = await newPage();
	const colors = ['red', 'green', 'blue', 'orange', 'purple'];
	const slide = (i: number) => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="100%" height="100%" fill="${colors[i]}"/></svg>`);
	const fixture = (links: string) => `<!doctype html><style>ul{list-style:none;margin:0;padding:0}img{width:400px;height:300px;display:block}nav a{display:inline-block;width:12px;height:12px;background:#ccc;cursor:pointer}nav a.current{background:#000}</style>
		<h2>Photos</h2><section class="wrapper"><ul class="grid"><li><a href="javascript:void(0);"><picture><img src="${slide(1)}" alt="Slide 2"></picture></a></li></ul><nav>${links}</nav></section>
		<script>
		const urls=${JSON.stringify(colors.map((_, i) => slide(i)))};const dots=[...document.querySelectorAll('nav a')];let index=1;
		function go(i){index=i;dots.forEach((dot,at)=>dot.classList.toggle('current',at===i));setTimeout(()=>{document.querySelector('.grid').innerHTML='<li><a href="javascript:void(0);"><picture><img src="'+urls[i]+'" alt="Slide '+(i+1)+'"></picture></a></li>';},150);}
		dots.forEach((dot,i)=>dot.onclick=event=>{event.preventDefault();go(i);});setInterval(()=>go((index+1)%urls.length),900);
		</script>`;
	const dots = (href = '') => colors.map((_, i) => `<a${href}${i === 1 ? ' class="current"' : ''}></a>`).join('');
	await page.setContent(fixture(dots()));
	const states = await captureGalleries(page);
	const gallery = states[0]?.gallery?.inline;
	expect(gallery, gallery?.failure ?? states[0]?.error).toMatchObject({ coverage: 'complete', restoration: 'verified' });
	expect(gallery!.frames.map(frame => frame.key)).toEqual(colors.map((_, i) => slide(i)));
	const html = wireCapturedGalleries(await page.content(), states);
	expect([...html.matchAll(/data-blocks-engine-capture-gallery-frame="(\d)"/g)].map(match => match[1])).toEqual(['0', '1', '2', '3', '4']);
	expect([...html.matchAll(/data-slide-index="(\d)"/g)].map(match => match[1])).toEqual(['0', '1', '2', '3', '4']);

	// The same row of links to other pages is navigation, not a pager.
	await page.setContent(fixture(dots(' href="/other"')));
	expect(await markGalleryRoots(page)).toEqual([]);
}, 60_000);
