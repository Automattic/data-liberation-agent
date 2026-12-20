import { expect, beforeAll, afterAll } from 'vitest';
import { it } from '../../../test/browser.js';

import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { snapshotComponents, exploreComponents, routeComponents } from './component-states.js';
import { captureTriggeredDialogs } from './interaction-capture.js';

const directory = resolve('.tmp-test/carousel-components');
beforeAll(async () => { mkdirSync(directory, { recursive: true });  });
afterAll(async () => {  rmSync(directory, { recursive: true, force: true }); });

// One browser pass per frame count, approximately 11 seconds each when idle:
// the 3s autoplay watch plus a settled observation per arrow step. Under the
// full suite's parallel browsers that exceeds the 15s default, so each pass
// declares its own bound.
for (const count of [14, 20]) it(`captures ${count} logical frames from the initial route without promoting a carousel to a dialog`, async ({ newPage }) => {
	const image = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="blue"/></svg>');
	const frame = (index: number, clone = false) => `<div class="slide" ${clone ? 'data-clone' : ''}><img data-src="${image}" src="${index === 0 ? image : 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'}"><span>Frame ${index}</span></div>`;
	const filename = resolve(directory, `${count}.html`);
	writeFileSync(filename, `<style>.carousel{position:relative;width:320px;height:110px;overflow:hidden}button{width:30px;height:20px}.carousel button{position:absolute;bottom:0;left:0}.carousel #next{left:40px}svg{width:10px;height:10px}.track{display:flex;width:max-content}.slide{width:320px;height:80px;flex:none}img{width:80px;height:80px}</style><section id="section"><div id="carousel" class="carousel" tabindex="0"><div class="track">${Array.from({ length: count }, (_, index) => frame(index)).join('')}${frame(0, true)}</div><button id="prev"><svg class="arrow-left"></svg></button><button id="next"><svg class="arrow-right"></svg></button><span id="counter">1 / ${count}</span></div></section><button aria-haspopup="dialog" aria-controls="dialog" onclick="document.querySelector('dialog').showModal()">Open dialog</button><dialog id="dialog">Real dialog<button onclick="this.parentElement.close()">Close</button></dialog><script>let index=0;const root=document.querySelector('#carousel');function move(delta){index=(index+delta+${count})%${count};const img=root.querySelectorAll('.slide img')[index];img.src=img.dataset.src;root.querySelector('.track').style.transform='translateX('+(-index*320)+'px)';document.querySelector('#counter').textContent=(index+1)+' / ${count}'}document.querySelector('#next').onclick=()=>move(1);document.querySelector('#prev').onclick=()=>move(-1);root.onkeydown=e=>{if(e.key==='ArrowRight')move(1)};root.ontouchend=()=>move(1);</script>`);
	const page = await newPage({ viewport: { width: 768, height: 900 }, hasTouch: true });
	try {
		await page.goto('file://' + filename);
		const baseline = await snapshotComponents(page);
		const nodes = await exploreComponents(page, baseline);
		const carousel = nodes.find(node => node.function === 'slideshow')!;
		expect(carousel.initial).toBe('slide-0');
		expect(carousel.slideshow?.frames).toHaveLength(count);
		expect(carousel.slideshow?.frames.map(frame => frame.id)).toEqual(Array.from({ length: count }, (_, index) => `slide-${index}`));
		expect(carousel.slideshow?.frames.every(frame => frame.media[0]?.asset === image)).toBe(true);
		expect(carousel.slideshow?.navigation.map(item => item.mode)).toEqual(['arrows', 'keyboard', 'swipe']);
		expect(carousel.slideshow?.views).toEqual([{ width: 768, framesPerView: 1 }]);
		expect(carousel.status).toBe('captured');
		const report = await captureTriggeredDialogs(page, 'file://' + filename, { skip: baseline.skip });
		const projected = routeComponents({ ...report, components: nodes });
		expect(projected.filter(node => node.kind === 'carousel')).toHaveLength(1);
		expect(projected.some(node => node.kind === 'dialog')).toBe(true);
		expect(await page.locator('#section > #carousel').count()).toBe(1);
		expect(await page.locator('#counter').textContent()).toBe(`1 / ${count}`);
	} finally { await page.close(); }
}, 45_000);

it('does not promote a header theme toggle that swaps two stacked footer images to a page-wide slideshow', async ({ newPage }) => {
	const image = (fill: string) => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="${fill}"/></svg>`);
	const filename = resolve(directory, 'theme-toggle.html');
	// A binary switch whose icons are positioned with left-*/right-* utilities, a
	// content button aligned with text-left, and a footer logo stacked in a grid.
	writeFileSync(filename, `<style>.logo{display:grid;width:80px;height:80px}.logo img{grid-area:1/1;width:80px;height:80px}.night .day,.day-mode .night{opacity:0}</style><main><div id="app" class="day-mode"><header><nav><a href="/">Home</a><div><button id="toggle" type="button" role="switch" aria-checked="false" aria-label="Switch to night mode"><span><svg class="icon-sun left-[5px]"></svg><svg class="icon-moon right-[5px]"></svg></span></button></div></nav></header><section><h1>Questions</h1><button type="button" class="text-left">How are hats shipped?</button></section><footer><a href="/"><span class="logo"><img class="day" src="${image('orange')}" alt="Logo"><img class="night" src="${image('green')}" alt=""></span></a></footer></div></main><script>document.querySelector('#toggle').onclick=()=>{const app=document.querySelector('#app');app.classList.toggle('night');app.classList.toggle('day-mode')}</script>`);
	const page = await newPage({ viewport: { width: 768, height: 900 } });
	try {
		await page.goto('file://' + filename);
		const baseline = await snapshotComponents(page);
		const nodes = await exploreComponents(page, baseline);
		expect(nodes.filter(node => node.function === 'slideshow')).toEqual([]);
		expect(await page.locator('#app > section').count()).toBe(1);
	} finally { await page.close(); }
}, 30_000);
