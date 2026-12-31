import { stripNodeIds } from './test-helpers/strip-node-ids.js';
import { resolveInteractionComponents, type ComponentPage } from './captured-interactions.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';
import { readResolvedPage } from './site-includes.js';
import type { InteractionStatesReport } from './screenshot/interaction-capture.js';
import { exploreComponents, snapshotComponents } from './screenshot/component-states.js';
import { wireCapturedComponents } from './static-components.js';

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('proves an unannotated phone disclosure through an overlay and replays it offline', async ({ newPage }) => {
	const phone = { id: 'mobile', width: 390, height: 844 };
	const desktop = { id: 'desktop', width: 1440, height: 900 };
	const page = await newPage({ viewport: desktop });
	const html = `<!doctype html><style>
		.bar{display:none;position:fixed;bottom:12px;right:12px}.bar ul{margin:0;padding:8px}
		.actions{display:none}.bar.open .actions{display:flex}.actions a{display:block;padding:8px}
		#cookie-cover{position:fixed;inset:0;background:#fff;z-index:100}
		@media(max-width:600px){.bar{display:block}}
	</style><main><div class="bar"><div class="shade"></div>
		<button id="quick" aria-label="Quick actions"><ul aria-hidden="true"><li></li><li></li><li></li></ul></button>
		<div class="actions"><a href="tel:+100">Phone</a><a href="mailto:a@example.com">Email</a></div>
	</div><div><button id="plain">Plain action</button><div>Visible neighbour</div></div>
	<div><button id="empty">Empty panel</button><div hidden></div></div>
	<div><form id="form"></form><button id="submit" form="form">Submit</button><div hidden>Hidden neighbour</div></div>
	<div><a href="/other"><button id="navigate">Navigate</button></a><div hidden>Hidden neighbour</div></div>
	<div id="cookie-cover">Cookies</div></main>`;
	await page.setContent(html);
	await page.evaluate(() => {
		for (const id of ['plain', 'empty', 'submit', 'navigate']) document.getElementById(id)!.onclick = () => document.body.setAttribute('data-unexpected-press', id);
		const button = document.querySelector('#quick')!;
		button.addEventListener('click', () => {
			const open = button.parentElement!.classList.toggle('open');
			button.firstElementChild!.classList.toggle('cross', open);
		});
	});
	const components = await exploreComponents(page, await snapshotComponents(page), undefined, [desktop, phone]);
	expect(components).toHaveLength(1);
	expect(components[0]).toMatchObject({ selector: '#quick', kind: 'disclosure', status: 'captured', initial: 'closed', viewport: phone });
	expect(components[0].transitions.map(({ from, to }) => [from, to])).toEqual([['closed', 'open'], ['open', 'closed']]);
	expect(await page.locator('body').getAttribute('data-unexpected-press')).toBeNull();
	expect(await page.locator('.bar').getAttribute('class')).toBe('bar');
	expect(page.viewportSize()).toEqual({ width: desktop.width, height: desktop.height });

	await page.setContent(wireCapturedComponents(html.replace('<div id="cookie-cover">Cookies</div>', ''), components));
	const trigger = page.getByRole('button', { name: 'Quick actions' });
	expect(await trigger.isVisible()).toBe(false);
	await page.setViewportSize(phone);
	const panel = page.locator('.bar > .actions');
	expect(await panel.isVisible()).toBe(false);
	await trigger.click();
	expect(await panel.isVisible()).toBe(true);
	expect(await panel.locator('a').count()).toBe(2);
	expect(await trigger.locator('.cross').count()).toBe(1);
	await trigger.click();
	expect(await panel.isVisible()).toBe(false);
	expect(await trigger.locator('.cross').count()).toBe(0);
	expect(await panel.count()).toBe(1);
});

const source = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{padding:20px}button{padding:10px}[hidden]{display:none}.excerpt{max-height:120px;overflow:hidden}.excerpt.expanded{max-height:none;overflow:visible}.excerpt p{height:240px;margin:0}</style></head><body><main>
<section id="tabs"><div role="tablist" id="tablist"><button id="first" role="tab" aria-selected="true" aria-controls="panel-first">First</button><button id="second" role="tab" aria-selected="false" aria-controls="panel-second">Second</button></div><div id="panel-first" role="tabpanel">Initially mounted</div></section>
<details id="disclosure" open><summary id="summary">Read details</summary><p>Initially open answer</p></details>
<section id="carousel" aria-roledescription="carousel"><div aria-roledescription="slide" id="slide-first">Initial slide</div><div aria-roledescription="slide" id="slide-second" hidden>Second slide</div><button id="previous">Previous</button><button id="next">Next</button></section>
${['First note', 'Second note'].map(text => `<article><div id="excerpt" class="excerpt"><div><p>${text}</p></div></div><button aria-expanded="false" aria-controls="excerpt"><span>Show more</span></button></article>`).join('')}
</main><script>
for(const button of document.querySelectorAll('article button'))button.onclick=()=>{const open=button.previousElementSibling.classList.toggle('expanded');button.setAttribute('aria-expanded',String(open));button.firstElementChild.textContent=open?'Show less':'Show more';};
for(const button of document.querySelectorAll('[role="tab"]'))button.onclick=()=>{for(const tab of document.querySelectorAll('[role="tab"]')){const active=tab===button;tab.setAttribute('aria-selected',String(active));document.getElementById(tab.getAttribute('aria-controls'))?.remove();if(active){const panel=document.createElement('div');panel.id=tab.getAttribute('aria-controls');panel.setAttribute('role','tabpanel');panel.textContent=tab.id==='first'?'Initially mounted':'Lazily mounted answer';document.querySelector('#tabs').append(panel);}}};
let slide=0;for(const button of document.querySelectorAll('#carousel button'))button.onclick=()=>{slide=1-slide;document.querySelectorAll('[aria-roledescription="slide"]').forEach((node,index)=>node.hidden=index!==slide);};
</script></body></html>`;

// One public pipeline pass, shared by all assertions (~15 seconds).
it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('captures the initial route before exploring lazy tabs, an open disclosure and a carousel', async ({ serve, newPage }) => {
	const parent = join(process.cwd(), '.tmp-test'); mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, 'component-states-'));
	let copy: string | undefined;
	const { server } = await serve((request, response) => {
		if (request.url === '/robots.txt') { response.end(''); return; }
		if (request.url?.includes('sitemap')) { response.statusCode = 404; response.end(); return; }
		response.setHeader('Content-Type', 'text/html'); response.end(copy ?? source);
	});

	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;

	try {
		const page = await newPage(); await page.goto(url);
		const pose = () => page.evaluate(() => ({ tab: document.querySelector('[role="tab"][aria-selected="true"]')?.id, disclosure: document.querySelector('details')?.open, slide: Array.from(document.querySelectorAll<HTMLElement>('[aria-roledescription="slide"]')).find(node => !node.hidden)?.id }));
		const before = await pose();
		const initialDom = await page.locator('main').evaluate(root => root.innerHTML);
		const result = await captureWebsite({ url, outputDir: root, captureImages: false, trustedOrigins: [url], learnFluid: false }, {
			findAdapter: () => ({ id: 'component-fixture', detect: () => true, discover: async () => ({ urls: [{ url }] }) }),
		});
		expect(result.summary.routesFailed).toBe(0);
		const evidence = resolveInteractionComponents(JSON.parse(readFileSync(join(root, 'interaction-states.json'), 'utf8')) as { pages: Array<Omit<InteractionStatesReport, 'components'> & ComponentPage> });
		const components = evidence.pages.find(page => page.sourceUrl === url)!.components!;
		expect(components.map(node => node.kind)).toEqual(['tabs', 'disclosure', 'carousel', 'disclosure', 'disclosure']);
		const excerpts = components.filter(node => node.clipped);
		expect(excerpts).toHaveLength(2);
		expect(excerpts.map(node => node.status)).toEqual(['captured', 'captured']);
		expect(excerpts[1]!.states.find(state => state.id === 'open')?.html).toContain('Second note');
		for (const [kind, initial, states, trigger] of [
			['tabs', 'tab-0', ['tab-0', 'tab-1'], '#second'],
			['disclosure', 'open', ['open', 'closed'], '#summary'],
			['carousel', 'slide-0', ['slide-0', 'slide-1'], '#next'],
		] as const) {
			const node = components.find(node => node.kind === kind)!;
			expect(node.initial).toBe(initial); expect(node.states.map(state => state.id)).toEqual(states);
			expect(node.transitions).toContainEqual(expect.objectContaining({ from: initial, trigger: { selector: trigger, action: 'click' } }));
		}
		expect(components[0].states.find(state => state.id === 'tab-1')?.html).toContain('Lazily mounted answer');
		copy = readResolvedPage(join(root, 'website'), join(root, 'website/index.html'));
		await page.goto(url); expect(await pose()).toEqual(before);
		// Remove only the newly materialized inactive panel and capture wiring.
		// The remaining route DOM must equal the source before any activation.
		const exportedInitialDom = await page.locator('main').evaluate(root => {
			const clone = root.cloneNode(true) as HTMLElement;
			clone.querySelector('#panel-second')?.remove();
			clone.querySelector('[data-blocks-engine-capture-tabs]')?.removeAttribute('data-blocks-engine-capture-tabs');
			for (const button of clone.querySelectorAll('[data-blocks-engine-capture-component-disclosure]')) button.removeAttribute('data-blocks-engine-capture-component-disclosure');
			return clone.innerHTML;
		});
		expect(stripNodeIds(exportedInitialDom)).toBe(initialDom);
		expect(evidence.pages[0]).not.toHaveProperty('states');
		expect(evidence.pages[0]).not.toHaveProperty('initialDialogs');
		expect(await page.locator('#panel-first').textContent()).toBe('Initially mounted');
		await page.locator('#second').click(); expect(await page.locator('#panel-second').isVisible()).toBe(true);
		expect(await page.locator('#panel-second').textContent()).toBe('Lazily mounted answer');
		await page.locator('#next').click();
		expect(await pose()).toMatchObject({ slide: 'slide-second' });
		await page.locator('#next').click();
		expect(await pose()).toMatchObject({ slide: 'slide-first' });
		for (const width of [1440, 390]) {
			await page.setViewportSize({ width, height: 900 });
			const heights = () => page.locator('.excerpt').evaluateAll(nodes => nodes.map(node => node.clientHeight));
			expect(await heights()).toEqual([120, 120]);
			await page.getByRole('button', { name: 'Show more' }).nth(1).click();
			expect(await heights()).toEqual([120, 240]);
			await page.getByRole('button', { name: 'Show less' }).click();
			expect(await heights()).toEqual([120, 120]);
		}
		const scriptless = await newPage({ javaScriptEnabled: false });
		await scriptless.goto(url);
		expect(await scriptless.locator('.excerpt').evaluateAll(nodes => nodes.map(node => node.clientHeight))).toEqual([120, 120]);
		expect(await scriptless.getByRole('button', { name: 'Show more' }).count()).toBe(2);
	} finally {
		  rmSync(root, { recursive: true, force: true });
	}
}, 180_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('proves a neighbour disclosure whose page mounts an element while the panel is open', async ({ newPage }) => {
	const phone = { id: 'mobile', width: 390, height: 844 };
	const page = await newPage({ viewport: phone });
	await page.setContent(`<!doctype html><style>.actions{display:none}.bar.open .actions{display:flex}</style>
		<main><div>Intro</div><div class="bar"><button aria-label="Quick actions">+</button>
		<div class="actions"><a href="tel:+100">Phone</a></div></div></main>`);
	await page.evaluate(() => {
		const button = document.querySelector('button')!;
		button.addEventListener('click', () => {
			// Every positional address after the backdrop moves by one while it is mounted.
			if (button.parentElement!.classList.toggle('open')) document.querySelector('main')!.prepend(Object.assign(document.createElement('div'), { id: 'backdrop' }));
			else document.querySelector('#backdrop')!.remove();
		});
	});
	const components = await exploreComponents(page, await snapshotComponents(page), undefined, [phone]);
	expect(components).toMatchObject([{ kind: 'disclosure', status: 'captured', initial: 'closed' }]);
	expect(await page.locator('#backdrop').count()).toBe(0);
	// The recorded addresses belong to the resting page.
	expect(await page.locator(components[0].selector).getAttribute('aria-label')).toBe('Quick actions');
	expect(await page.locator(components[0].panel!).getAttribute('class')).toBe('actions');
});

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('follows a neighbour disclosure its framework rebuilds on every press, but not a panel the press mounts', async ({ newPage }) => {
	const phone = { id: 'mobile', width: 390, height: 844 };
	const page = await newPage({ viewport: phone });
	const drive = async (openPanel: string) => {
		await page.setContent('<!doctype html><main><p>Intro</p><div class="host"></div></main>');
		await page.evaluate(openPanel => {
			const host = document.querySelector('.host')!;
			const render = (open: boolean) => {
				host.innerHTML = `<div class="bar"><button aria-label="Quick actions"><i></i></button>${open ? openPanel : '<div class="actions" style="display:none"><a href="tel:+100">Phone</a></div>'}</div>`;
				host.querySelector('button')!.onclick = () => render(!open);
			};
			render(false);
		}, openPanel);
		return exploreComponents(page, await snapshotComponents(page), undefined, [phone]);
	};
	expect(await drive('<div class="actions"><a href="tel:+100">Phone</a></div>')).toMatchObject([{ kind: 'disclosure', status: 'captured' }]);
	expect(await drive('<div class="other"><a href="/a">Something else</a></div>')).toEqual([]);
});

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('replays what a container class shows inside a neighbour panel', async ({ newPage }) => {
	const phone = { id: 'mobile', width: 390, height: 844 };
	const page = await newPage({ viewport: phone });
	const html = `<!doctype html><style>.actions a{display:block;transition:opacity .2s .2s}.rest .actions{display:none}.rest .actions a{opacity:0}</style>
		<main><p>Intro</p><div class="bar rest"><button aria-label="Quick actions">+</button><div class="actions"><a href="tel:+100">Phone</a></div></div></main>`;
	await page.setContent(html);
	await page.evaluate(() => { document.querySelector('button')!.onclick = () => document.querySelector('.bar')!.classList.toggle('rest'); });
	const components = await exploreComponents(page, await snapshotComponents(page), undefined, [phone]);
	await page.setContent(wireCapturedComponents(html, components));
	await page.getByRole('button', { name: 'Quick actions' }).click();
	const link = page.locator('.actions a');
	expect(await link.isVisible()).toBe(true);
	await expect.poll(() => link.evaluate(node => getComputedStyle(node).opacity)).toBe('1');
	expect(await page.locator('.bar').getAttribute('class')).toBe('bar');
	await page.getByRole('button', { name: 'Quick actions' }).click();
	expect(await link.isVisible()).toBe(false);
	expect(await page.locator('.bar').getAttribute('class')).toBe('bar rest');
});

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('retries a missed press and replays the proven neighbour disclosure', async ({ newPage }) => {
	const viewport = { id: 'mobile', width: 390, height: 844 };
	const page = await newPage({ viewport });
	const html = `<!doctype html><section><button id="options">Show options</button><div id="choices" hidden><a href="/details">Details</a></div></section>`;
	await page.setContent(html);
	await page.evaluate(() => {
		const button = document.querySelector<HTMLButtonElement>('#options')!;
		const panel = document.querySelector<HTMLElement>('#choices')!;
		let ready = false;
		button.onclick = () => {
			// The first activation warms the runtime but does not reach its handler.
			if (ready) panel.hidden = !panel.hidden;
			ready = true;
		};
	});
	const components = await exploreComponents(page, await snapshotComponents(page), undefined, [viewport]);
	expect(components).toMatchObject([{ selector: '#options', panel: '#choices', kind: 'disclosure', status: 'captured' }]);
	expect(await page.locator('#choices').isVisible()).toBe(false);

	await page.setContent(wireCapturedComponents(html, components));
	await page.locator('#options').click();
	expect(await page.locator('#choices').isVisible()).toBe(true);
	await page.locator('#options').click();
	expect(await page.locator('#choices').isVisible()).toBe(false);
});

const collapse = (label: string, text: string) => `<li><button type="button" aria-expanded="false" class="toggle"><h2>${label}</h2><i>+</i></button><div style="height:0;overflow:hidden" aria-hidden="true" class="fold"><div style="display:none"><p>${text}</p></div></div></li>`;
/** Page-side: a collapse library that animates the panel's height and only then lets it size itself. */
const runCollapses = () => {
	for (const button of document.querySelectorAll<HTMLElement>('.toggle')) button.onclick = () => {
		const fold = button.nextElementSibling as HTMLElement;
		const content = fold.firstElementChild as HTMLElement;
		const open = button.getAttribute('aria-expanded') === 'false';
		button.setAttribute('aria-expanded', String(open));
		button.querySelector('i')!.textContent = open ? '-' : '+';
		fold.setAttribute('aria-hidden', String(!open));
		content.style.display = '';
		fold.style.transition = 'height 700ms';
		if (!open) fold.style.height = `${content.offsetHeight}px`;
		fold.getBoundingClientRect();
		fold.style.height = open ? `${content.offsetHeight}px` : '0px';
		fold.ontransitionend = () => {
			fold.style.transition = '';
			if (open) { fold.style.height = 'auto'; fold.style.overflow = 'visible'; } else { fold.style.overflow = 'hidden'; content.style.display = 'none'; }
		};
	};
};

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('records a collapse button that declares its state but names no panel, once the panel has settled', async ({ newPage }) => {
	const phone = { id: 'mobile', width: 390, height: 844 };
	const page = await newPage({ viewport: phone });
	const html = `<!doctype html><main><p>Intro</p><ul>${collapse('Delivery', 'Ships in two days.')}</ul></main>`;
	await page.setContent(html);
	await page.evaluate(runCollapses);
	const components = await exploreComponents(page, await snapshotComponents(page), undefined, [phone]);
	expect(components).toMatchObject([{ kind: 'disclosure', status: 'captured', initial: 'closed' }]);
	const open = components[0].states.find(state => state.id === 'open')!.html;
	expect(open).toContain('Ships in two days.');
	expect(open).toContain('height: auto');
	expect(await page.locator('.toggle').getAttribute('aria-expanded')).toBe('false');
	expect(await page.locator('.toggle').getAttribute('aria-controls')).toBeNull();

	await page.setContent(wireCapturedComponents(html, components));
	const trigger = page.getByRole('button', { name: 'Delivery' });
	const answer = page.getByText('Ships in two days.');
	expect(await answer.isVisible()).toBe(false);
	await trigger.click();
	expect(await answer.isVisible()).toBe(true);
	expect(await trigger.getAttribute('aria-expanded')).toBe('true');
	await trigger.click();
	expect(await answer.isVisible()).toBe(false);
	expect(await trigger.getAttribute('aria-expanded')).toBe('false');
});

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('leaves navigation submenus alone and keeps the probes of undeclared buttons', async ({ newPage }) => {
	const phone = { id: 'mobile', width: 390, height: 844 };
	const page = await newPage({ viewport: phone });
	await page.setContent(`<!doctype html><style>.actions{display:none}.bar.open .actions{display:flex}</style>
		<nav><ul><li><a href="/shop">Shop</a><button type="button" aria-expanded="false" aria-label="Shop submenu">v</button><ul hidden><li><a href="/shop/new">New</a></li></ul></li></ul></nav>
		<main><ul>${Array.from({ length: 6 }, (_, index) => collapse(`Question ${index}`, `Answer ${index}`)).join('')}</ul>
		<div><div class="bar"><button aria-label="Quick actions">+</button><div class="actions"><a href="tel:+100">Phone</a></div></div></div></main>`);
	await page.evaluate(runCollapses);
	await page.evaluate(() => {
		document.querySelector<HTMLElement>('nav button')!.onclick = () => document.body.setAttribute('data-unexpected-press', '');
		document.querySelector<HTMLElement>('.bar button')!.onclick = () => document.querySelector('.bar')!.classList.toggle('open');
	});
	const components = await exploreComponents(page, await snapshotComponents(page), undefined, [phone]);
	expect(await page.locator('body').getAttribute('data-unexpected-press')).toBeNull();
	expect(components.map(component => component.status)).toEqual(Array(5).fill('captured'));
	expect(components[0].states[0].html).toContain('Quick actions');
	expect(components[4].states[1].html).toContain('Answer 3');
}, 60_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('replays a collapse button in every device copy of an assembled page', async ({ newPage }) => {
	const phone = { id: 'mobile', width: 390, height: 844 };
	const page = await newPage({ viewport: phone });
	const section = `<main><ul>${collapse('Delivery', 'Ships in two days.')}</ul></main>`;
	await page.setContent(`<!doctype html>${section}`);
	await page.evaluate(runCollapses);
	const components = await exploreComponents(page, await snapshotComponents(page), undefined, [phone]);
	const other = `<main><ul>${collapse('Delivery', 'Collected in store.')}</ul></main>`;
	await page.setContent(wireCapturedComponents(`<!doctype html><div data-copy="phone">${section}</div><div data-copy="wide"><div>${section}</div></div><div data-copy="other">${other}</div>`, components));
	for (const copy of ['phone', 'wide']) {
		const answer = page.locator(`[data-copy="${copy}"] p`);
		expect(await answer.isVisible()).toBe(false);
		await page.locator(`[data-copy="${copy}"] button`).click();
		expect(await answer.isVisible()).toBe(true);
	}
	// A panel with other content was never observed.
	expect(await page.locator('[data-copy="other"] button').getAttribute('aria-controls')).toBeNull();
	const ids = await page.locator('[id]').evaluateAll(nodes => nodes.map(node => node.id));
	expect(new Set(ids).size).toBe(ids.length);
});
