import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';
import { readResolvedPage } from './site-includes.js';
import { captureRouteNavigation, type InteractionStatesReport } from './screenshot/interaction-capture.js';
import { inPlaceView, reserveInPlaceViewRoutes, selectInPlaceView, withInPlaceViews } from './screenshot/in-place-views.js';

// Reduced single-page site: header buttons replace <main> in place and never
// change the URL. "Menu" toggles a disclosure and "Theme" changes no content;
// neither is a view. Only the entrypoint is discovered.
const source = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;font:16px sans-serif}header{display:flex;gap:12px;padding:12px}main{padding:24px}#panel{padding:8px}</style>
</head><body><header><nav><button type="button" onclick="show('home')">Home</button><button type="button" onclick="show('about')">About us</button><button type="button" onclick="show('contact')">Contact</button></nav>
<button id="theme" type="button" onclick="document.body.dataset.theme='dark'">Theme</button><button id="menu" type="button" aria-expanded="false" onclick="toggle(this)">Menu</button></header>
<div id="panel" hidden>Extra links</div>
<main id="app"></main>
<script>
const views={
home:'<h1>Welcome to the sample studio</h1><p>We make plain example pages for testing. Each section below is placeholder copy written for this fixture.</p><p>Read about our team or get in touch.</p>',
about:'<h1>About the team</h1><p>Our small group writes neutral fixture text. Nobody here owns a real business, and these words describe nothing.</p><ul><li>Founded long ago</li><li>Three people</li></ul>',
contact:'<h1>Contact form</h1><p>Send a message using the fields below. Replies arrive within a few days, by email.</p><form><label>Email <input type="email"></label></form>'};
function show(name){document.getElementById('app').innerHTML=views[name];scrollTo(0,0);}
function toggle(button){const panel=document.getElementById('panel');panel.hidden=!panel.hidden;button.setAttribute('aria-expanded',String(!panel.hidden));}
show('home');
</script></body></html>`;

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('captures header views that replace the main content in place as linked routes', async ({ serve }) => {
	const parent = join(process.cwd(), '.tmp-test');
	mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, 'in-place-views-'));
	const { server } = await serve((request, response) => {
		if (request.url === '/') { response.setHeader('Content-Type', 'text/html'); response.end(source); return; }
		response.writeHead(404); response.end();
	});
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
	try {
		const result = await captureWebsite({ url, outputDir: root, captureImages: false, trustedOrigins: [url], learnFluid: false }, {
			findAdapter: () => ({ id: 'neutral-in-place-views', detect: () => true, discover: async () => ({ urls: [{ url }] }) }),
		});
		expect(result.summary.routesFailed).toBe(0);
		const receipt = JSON.parse(readFileSync(result.captureReceiptPath, 'utf8')) as { routes: Array<{ url: string }> };
		expect(receipt.routes.map(route => route.url).sort()).toEqual([url, `${url}about-us/`, `${url}contact/`]);

		const report = JSON.parse(readFileSync(join(root, 'interaction-states.json'), 'utf8')) as { pages: InteractionStatesReport[] };
		const home = report.pages.find(page => page.sourceUrl === url)!;
		expect(Object.fromEntries((home.routeNavigation ?? []).map(route => [route.label, route.url]))).toEqual({
			Home: url, 'About us': `${url}about-us/`, Contact: `${url}contact/`,
		});

		const website = join(root, 'website');
		const about = readResolvedPage(website, join(website, 'about-us', 'index.html'));
		expect(about).toContain('About the team');
		expect(about).not.toContain('Welcome to the sample studio');
		expect(readResolvedPage(website, join(website, 'contact', 'index.html'))).toContain('Contact form');

		// The home document keeps the home view; every view's buttons become links.
		const homeHtml = readResolvedPage(website, join(website, 'index.html'));
		expect(homeHtml).toContain('Welcome to the sample studio');
		expect(homeHtml).toMatch(/<a [^>]*href="[^"]*about-us\/index\.html"[^>]*>About us<\/a>/);
		expect(homeHtml).toMatch(/<a [^>]*href="[^"]*contact\/index\.html"[^>]*>Contact<\/a>/);
		expect(about).toMatch(/<a [^>]*href="[^"]*index\.html"[^>]*>Home<\/a>/);
		expect(about).toMatch(/<a [^>]*href="[^"]*contact\/index\.html"[^>]*>Contact<\/a>/);
		const aboutReport = report.pages.find(page => page.sourceUrl === `${url}about-us/`)!;
		expect(Object.fromEntries((aboutReport.routeNavigation ?? []).map(route => [route.label, route.url]))).toEqual({
			Home: url, 'About us': `${url}about-us/`, Contact: `${url}contact/`,
		});
		expect(homeHtml).toMatch(/<button id="theme"/);
		expect(homeHtml).toMatch(/<button id="menu"/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 240_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('probes a view route from its own view after an earlier probe moved the page', async ({ newPage }) => {
	const origin = 'https://in-place-views.test';
	const page = await newPage();
	await page.route(`${origin}/**`, route => route.fulfill({ contentType: 'text/html', body: source }));
	await withInPlaceViews(async () => {
		await page.goto(`${origin}/`);
		await captureRouteNavigation(page, `${origin}/`);
		await page.goto(`${origin}/about-us/`);
		await selectInPlaceView(page, `${origin}/about-us/`);
		// Another header probe leaves the contact view showing.
		await page.getByRole('button', { name: 'Contact' }).click();
		const routes = await captureRouteNavigation(page, `${origin}/about-us/`);
		expect(Object.fromEntries(routes.map(route => [route.label, route.url]))).toEqual({
			Home: `${origin}/`, 'About us': `${origin}/about-us/`, Contact: `${origin}/contact/`,
		});
		expect(await page.locator('main h1').textContent()).toBe('About the team');
	});
}, 60_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('keeps the views of one capture run out of the next', async ({ newPage }) => {
	const origin = 'https://in-place-views.test';
	const page = await newPage();
	await page.route(`${origin}/**`, route => route.fulfill({ contentType: 'text/html', body: source }));
	const probe = async () => {
		await page.goto(`${origin}/`);
		return Object.fromEntries((await captureRouteNavigation(page, `${origin}/`)).map(route => [route.label, route.url]));
	};
	const expected = { Home: `${origin}/`, 'About us': `${origin}/about-us/`, Contact: `${origin}/contact/` };
	await withInPlaceViews(async () => {
		expect(await probe()).toEqual(expected);
		expect(inPlaceView(`${origin}/about-us/`)).toBeDefined();
	});
	// Outside a run nothing is recorded or served as a view.
	expect(inPlaceView(`${origin}/about-us/`)).toBeUndefined();
	expect(await probe()).toEqual({});
	await withInPlaceViews(async () => {
		// A second run of the same origin starts empty and names its views afresh.
		expect(inPlaceView(`${origin}/about-us/`)).toBeUndefined();
		expect(await probe()).toEqual(expected);
	});
}, 60_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('never names a view with the path of a real route', async ({ newPage }) => {
	const origin = 'https://in-place-views.test';
	// The page also links to a real "/about-us" page.
	const linked = source.replace('<main id="app">', '<p><a href="/about-us">Team page</a></p><main id="app">');
	const page = await newPage();
	await page.route(`${origin}/**`, route => route.fulfill({ contentType: 'text/html', body: linked }));
	await withInPlaceViews(async () => {
		// A sitemap or an earlier page queued a real "/contact/" route.
		reserveInPlaceViewRoutes([`${origin}/`, `${origin}/contact/`]);
		await page.goto(`${origin}/`);
		const routes = await captureRouteNavigation(page, `${origin}/`);
		expect(Object.fromEntries(routes.map(route => [route.label, route.url]))).toEqual({
			Home: `${origin}/`, 'About us': `${origin}/about-us-2/`, Contact: `${origin}/contact-2/`,
		});
		expect(inPlaceView(`${origin}/about-us/`)).toBeUndefined();
		expect(inPlaceView(`${origin}/contact/`)).toBeUndefined();
	});
}, 60_000);
