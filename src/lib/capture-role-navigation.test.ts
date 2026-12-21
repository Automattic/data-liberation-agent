import { resolveInteractionComponents, type ComponentPage } from './captured-interactions.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import * as cheerio from 'cheerio';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';
import { readResolvedPage } from './site-includes.js';
import type { InteractionStatesReport } from './screenshot/interaction-capture.js';

// Reduced Radix/shadcn Select portal and button-router header shapes. Neither
// relies on framework names, inferred labels, or aria-haspopup for semantics.
// Discovery lists /about; /contact is reachable only through its router button
// (#2450), so capturing it proves the observed destination joins the frontier.
const source = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;padding:20px}header{display:flex;gap:20px}button{padding:12px}main{margin-top:30px}[data-radix-popper-content-wrapper]{position:absolute;top:180px;background:white;padding:12px}</style>
</head><body><header><button id="home" type="button">Home</button><button id="about" type="button">About</button><button id="contact" type="button">Contact</button><button id="action" type="button">Refresh</button></header>
<main><h1>Choose a country</h1><form><label id="country-label" for="country">Country</label><button id="country" type="button" role="combobox" aria-labelledby="country-label" aria-expanded="false" aria-controls="radix-options">Select country</button><button id="region" type="button" aria-controls="region-popper" aria-expanded="false">Select region</button></form></main>
<div id="region-popper" hidden><div role="listbox" aria-label="Region"><div role="option">North</div><div role="option">South</div></div></div>
<script>
for(const button of document.querySelectorAll('header button:not(#action)'))button.onclick=()=>{history.pushState({},'',button.id==='home'?'/':'/'+button.id);};
document.querySelector('#action').onclick=()=>document.body.dataset.refreshed='yes';
const trigger=document.querySelector('#country');
function close(){document.querySelector('[data-radix-popper-content-wrapper]')?.remove();trigger.setAttribute('aria-expanded','false');}
trigger.onclick=()=>{if(trigger.getAttribute('aria-expanded')==='true'){close();return;}
trigger.setAttribute('aria-expanded','true');const wrapper=document.createElement('div');wrapper.setAttribute('data-radix-popper-content-wrapper','');
wrapper.innerHTML='<div id="radix-options" role="listbox" aria-labelledby="country-label"><div role="option" tabindex="-1">Canada</div><div role="option" tabindex="-1">Ghana</div></div>';document.body.append(wrapper);};
const region=document.querySelector('#region'),regionPopper=document.querySelector('#region-popper');
region.onclick=()=>{regionPopper.hidden=!regionPopper.hidden;region.setAttribute('aria-expanded',String(!regionPopper.hidden));};
addEventListener('keydown',event=>{if(event.key==='Escape'){close();regionPopper.hidden=true;region.setAttribute('aria-expanded','false');}});
</script></body></html>`;

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('exports owned listbox semantics and observed header router destinations through the public capture API', async ({ serve, newPage }) => {
	const parent = join(process.cwd(), '.tmp-test');
	mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, 'role-navigation-'));
	let copyRoot: string | undefined;
	const { server } = await serve((request, response) => {
		if (request.url?.includes('liberation-absent-')) {response.writeHead(404); response.end(); return;}
		if (request.url === '/robots.txt') { response.end(''); return; }
		if (request.url?.includes('sitemap')) { response.statusCode = 404; response.end(); return; }
		response.setHeader('Content-Type', 'text/html');
		response.end(request.url === '/copy/' && copyRoot ? readResolvedPage(copyRoot, join(copyRoot, 'index.html')) : source);
	});

	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;

	try {
		const result = await captureWebsite({ url, outputDir: root, captureImages: false, trustedOrigins: [url], learnFluid: false }, {
			findAdapter: () => ({ id: 'neutral-surfaces', detect: () => true, discover: async () => ({ urls: [url, `${url}about`].map(url => ({ url })) }) }),
		});
		expect(result.summary.routesFailed).toBe(0);
		expect(result.summary.routesDiscovered).toBe(3);
		const receipt = JSON.parse(readFileSync(result.captureReceiptPath, 'utf8')) as { routes: Array<{ url: string }> };
		expect(receipt.routes.map(route => route.url)).toContain(`${url}contact`);
		copyRoot = join(root, 'website');
		const evidence = resolveInteractionComponents(JSON.parse(readFileSync(join(root, 'interaction-states.json'), 'utf8')) as { pages: Array<Omit<InteractionStatesReport, 'components'> & ComponentPage> });
		const entry = evidence.pages.find(page => page.sourceUrl === url)!;
		for (const id of ['country', 'region']) {
			expect(entry.components?.find(node => node.selector === `#${id}` || node.states.some(state => state.evidence?.trigger.id === id))?.kind).toBe('listbox');
		}
		expect(entry.routeNavigation?.find(route => route.id === 'about')?.url).toBe(`${url}about`);
		expect(entry.routeNavigation?.find(route => route.id === 'contact')?.url).toBe(`${url}contact`);
		expect(existsSync(join(copyRoot, 'about', 'index.html'))).toBe(true);
		expect(existsSync(join(copyRoot, 'contact', 'index.html'))).toBe(true);
		const html = readResolvedPage(copyRoot, join(copyRoot, 'index.html'));
		expect(html).toContain('data-blocks-engine-capture-listbox-trigger');
		expect(html).not.toContain('data-blocks-engine-capture-dialog-trigger');
		const page = await newPage();
		await page.goto(`${url}copy/`);
		expect(await page.locator('#about').evaluate(el => el.tagName)).toBe('A');
		expect(new URL((await page.locator('#about').getAttribute('href'))!, url).pathname).toBe('/about/index.html');
		expect(new URL((await page.locator('#contact').getAttribute('href'))!, url).pathname).toBe('/contact/index.html');
		expect(await page.locator('#action').evaluate(el => el.tagName)).toBe('BUTTON');
		await page.locator('#country').click();
		await expect.poll(() => page.getByRole('listbox', { name: 'Country' }).isVisible()).toBe(true);
		expect(await page.getByRole('dialog').count()).toBe(0);
		await page.getByRole('option', { name: 'Ghana' }).click();
		expect(await page.locator('#country').textContent()).toBe('Ghana');
		expect(await page.locator('#country').getAttribute('aria-expanded')).toBe('false');
		expect(await page.locator('label[for="country"]').textContent()).toBe('Country');
		await page.locator('#country').click();
		await page.keyboard.press('Escape');
		expect(await page.getByRole('listbox', { name: 'Country' }).isVisible()).toBe(false);
		await page.locator('#region').click();
		expect(await page.getByRole('option', { name: 'South' }).isVisible()).toBe(true);
		await page.getByRole('option', { name: 'South' }).click();
		expect(await page.locator('#region').textContent()).toBe('South');
		expect(await page.locator('#region').getAttribute('aria-expanded')).toBe('false');
		expect(await page.locator('[role="option"]').count()).toBe(4);
		expect(await page.locator('#region-popper').count()).toBe(1);
	} finally {

		rmSync(root, { recursive: true, force: true });
	}
}, 180_000);

// Reduced Canva nav (#2673): router-driven menu anchors carry an empty href,
// so /about is reachable only by observing the click, like a header button.
const emptyHrefNav = `<!doctype html><title>Shop</title>
<nav><ul><li><a role="menuitem" href="">Home</a></li><li><a role="menuitem" href="">About us</a></li></ul></nav>
<main></main>
<script>
document.querySelectorAll('nav a').forEach(a => a.addEventListener('click', e => { e.preventDefault(); history.pushState(null, '', a.textContent === 'About us' ? '/about' : '/'); render(); }));
function render(){ document.querySelector('main').innerHTML = location.pathname === '/about' ? '<h1>About us</h1><p>Our story</p>' : '<h1>Products</h1>'; }
render();
</script>`;

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('captures and links the destination of a router-driven nav anchor with an empty href', async ({ serve }) => {
	const parent = join(process.cwd(), '.tmp-test');
	mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, 'empty-href-navigation-'));
	const { server } = await serve((request, response) => {
		if (request.url?.includes('liberation-absent-')) {response.writeHead(404); response.end(); return;}
		if (request.url === '/robots.txt') { response.end(''); return; }
		if (request.url?.includes('sitemap')) { response.statusCode = 404; response.end(); return; }
		response.setHeader('Content-Type', 'text/html');
		response.end(emptyHrefNav);
	});
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
	try {
		const result = await captureWebsite({ url, outputDir: root, captureImages: false, trustedOrigins: [url], learnFluid: false }, {
			findAdapter: () => ({ id: 'neutral-surfaces', detect: () => true, discover: async () => ({ urls: [{ url }] }) }),
		});
		expect(result.summary.routesFailed).toBe(0);
		const receipt = JSON.parse(readFileSync(result.captureReceiptPath, 'utf8')) as { routes: Array<{ url: string }> };
		expect(receipt.routes.map(route => route.url)).toContain(`${url}about`);
		const evidence = JSON.parse(readFileSync(join(root, 'interaction-states.json'), 'utf8')) as { pages: Array<{ sourceUrl: string; routeNavigation?: Array<{ label: string; url: string }> }> };
		expect(evidence.pages.find(page => page.sourceUrl === url)?.routeNavigation?.find(route => route.label === 'About us')?.url).toBe(`${url}about`);
		const copyRoot = join(root, 'website');
		expect(existsSync(join(copyRoot, 'about', 'index.html'))).toBe(true);
		const $ = cheerio.load(readResolvedPage(copyRoot, join(copyRoot, 'index.html')));
		const about = $('nav a').filter((_, element) => $(element).text().trim() === 'About us');
		expect(about.length).toBeGreaterThan(0);
		about.each((_, element) => {
			expect($(element).attr('role')).toBe('menuitem');
			expect(new URL($(element).attr('href') ?? '', url).pathname).toBe('/about/index.html');
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 180_000);

// Reduced Canva page links (#2679): body anchors carry a fragment no element
// names (each twice, desktop and mobile copies) and the router pushes the page
// route on click. Studio is linked only from a closed (inert, hidden) menu.
// The site root is the authored <base>, so off the entrypoint the browser
// resolves each fragment against the root document. A skip link naming a
// real element stays an in-page jump.
const fragmentRouteLinks = `<!doctype html><base href="/"><title>Gallery</title>
<a class="skip" href="#content">Skip to content</a>
<div class="menu" inert aria-hidden="true" style="visibility:hidden"><a href="#page-studio" target="_self">Studio</a></div>
<main id="content"><h1></h1>
<div class="desktop"><a href="#page-home" target="_self">Home</a> <a href="#page-murals" target="_self">Murals</a></div>
<div class="mobile"><a href="#page-home" target="_self">Home</a> <a href="#page-murals" target="_self">Murals</a></div>
</main>
<script>
const routes = { '#page-home': '/', '#page-murals': '/murals', '#page-studio': '/studio' };
document.querySelectorAll('a[href^="#page-"]').forEach(a => a.addEventListener('click', e => { e.preventDefault(); history.pushState(null, '', routes[a.getAttribute('href')]); render(); }));
function render(){ document.querySelector('h1').textContent = location.pathname === '/murals' ? 'Murals' : 'Gallery'; }
render();
</script>`;

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('links router-driven fragment anchors that name no element to their captured routes on every page', async ({ serve }) => {
	const parent = join(process.cwd(), '.tmp-test');
	mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, 'fragment-route-links-'));
	const { server } = await serve((request, response) => {
		if (request.url?.includes('liberation-absent-')) {response.writeHead(404); response.end(); return;}
		if (request.url === '/robots.txt') { response.end(''); return; }
		if (request.url?.includes('sitemap')) { response.statusCode = 404; response.end(); return; }
		response.setHeader('Content-Type', 'text/html');
		response.end(fragmentRouteLinks);
	});
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
	try {
		// Both routes are discovered up front, as a sitemap lists them.
		const result = await captureWebsite({ url, outputDir: root, captureImages: false, trustedOrigins: [url], learnFluid: false }, {
			findAdapter: () => ({ id: 'neutral-surfaces', detect: () => true, discover: async () => ({ urls: [{ url }, { url: `${url}murals` }, { url: `${url}studio` }] }) }),
		});
		expect(result.summary.routesFailed).toBe(0);
		const evidence = JSON.parse(readFileSync(join(root, 'interaction-states.json'), 'utf8')) as { pages: Array<{ sourceUrl: string; routeNavigation?: Array<{ href?: string; url: string }> }> };
		expect(evidence.pages.find(page => page.sourceUrl === url)?.routeNavigation?.filter(route => route.href).map(route => [route.href, route.url])).toEqual([['#page-studio', `${url}studio`], ['#page-murals', `${url}murals`]]);
		const copyRoot = join(root, 'website');
		for (const [page, documentPath] of [['index.html', '/index.html'], [join('murals', 'index.html'), '/murals/index.html']]) {
			const $ = cheerio.load(readResolvedPage(copyRoot, join(copyRoot, page)));
			const destinations = (label: string) => $('main a').filter((_, element) => $(element).text().trim() === label)
				.map((_, element) => new URL($(element).attr('href') ?? '', new URL(documentPath, url)).pathname).get();
			expect(destinations('Murals')).toEqual(['/murals/index.html', '/murals/index.html']);
			expect(destinations('Home')).toEqual(['/index.html', '/index.html']);
			expect(new URL($('.menu a').attr('href') ?? '', new URL(documentPath, url)).pathname).toBe('/studio/index.html');
			expect(new URL($('a.skip').attr('href') ?? '', new URL(documentPath, url)).hash).toBe('#content');
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 180_000);
