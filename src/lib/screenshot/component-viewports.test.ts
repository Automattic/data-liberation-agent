import { expect } from 'vitest';
import { it } from '../../../test/browser.js';

import { exploreComponents, snapshotComponents } from './component-states.js';
import { captureFluidBaseline } from './fluid-baseline.js';
import { withReadOnlyProbes } from './probe-guards.js';
import { wireCapturedComponents } from '../static-components.js';

// One browser pass, approximately three seconds. Uses the screenshotter's
// snapshot -> read-only exploration path, without a second capture pipeline.
it('explores responsive disclosures where they render and restores the capture viewport', async ({ newPage }) => {

	const desktop = { id: 'desktop', width: 1440, height: 900 };
	const mobile = { id: 'mobile', width: 390, height: 900 };
	const page = await newPage({ viewport: desktop });
	{
		await page.setContent(`<style>
			#mobile, #never { display:none }
			@media(max-width:767px) { #mobile { display:block } #desktop { display:none } }
		.search-form__lightbox { display:none; position:fixed; inset:0; background:white; z-index:10 }
		#search-form { min-height:20px }
		#search-form.is-active .search-form__lightbox { display:block }
		#search { display:none } @media(max-width:767px) { #search { display:block } }
		</style>
		<header id="search"><button id="search-toggle" aria-label="Toggle search" aria-controls="search-form" aria-expanded="false">Search</button>
		<form id="search-form" aria-hidden="true"><div class="search-form__lightbox"><input id="search-field" type="search"><div role="button" tabindex="0" class="search-form__lightbox-close"><span>Close</span></div></div></form></header>
		${['mobile', 'desktop', 'never'].map(id => `<section id="${id}"><button id="${id}-toggle" aria-expanded="false" aria-controls="${id}-panel">Search</button><div id="${id}-panel" hidden><input type="search"></div></section>`).join('')}
		<script>document.querySelectorAll('button').forEach(button => button.onclick = () => {
			const open = button.getAttribute('aria-expanded') !== 'true';
			button.setAttribute('aria-expanded', String(open));
			document.getElementById(button.getAttribute('aria-controls')).hidden = !open;
		});
		const form = document.getElementById('search-form');
		document.getElementById('search-toggle').onclick = () => {
			const open = form.classList.toggle('is-active');
			form.setAttribute('aria-hidden', String(!open));
			document.getElementById('search-toggle').setAttribute('aria-expanded', String(open));
		};
		const close = () => { form.classList.remove('is-active'); form.setAttribute('aria-hidden', 'true'); document.getElementById('search-toggle').setAttribute('aria-expanded', 'false'); };
		document.querySelector('.search-form__lightbox-close').onclick = close;
		</script>`);
		const baseline = await snapshotComponents(page);
		const components = await withReadOnlyProbes(page, () => exploreComponents(page, baseline, undefined, [desktop, mobile]));
		for (const viewport of [desktop, mobile]) {
			const component = components.find(node => node.selector === `#${viewport.id}-toggle`)!;
			expect(component.status).toBe('captured');
			expect(component.reason).toBeUndefined();
			expect(component.viewport).toEqual(viewport);
			expect(component.states.map(state => state.id)).toEqual(['closed', 'open']);
			expect(component.transitions.map(edge => [edge.from, edge.to])).toEqual([['closed', 'open'], ['open', 'closed']]);
		}
		const search = components.find(node => node.selector === '#search-toggle')!;
		expect(search).toMatchObject({ status: 'captured', viewport: mobile });
		const open = search.states.find(state => state.id === 'open')!;
		expect(open.evidence).toMatchObject({ status: 'captured', trigger: { selector: '#search-toggle', ariaControls: 'search-form' }, dialog: { selector: '#search-form', tag: 'form', presentation: 'overlay', ancestorState: { status: 'unverified' }, rootClassState: [] } });
		expect(open.evidence?.dialog?.html).toContain('search-form__lightbox');
		expect(search.transitions.map(edge => [edge.from, edge.to])).toEqual([['closed', 'open'], ['open', 'closed']]);
		expect(await page.locator(search.transitions[1].trigger.selector).getAttribute('class')).toBe('search-form__lightbox-close');
		expect(components.find(node => node.selector === '#never-toggle')).toMatchObject({
			status: 'partial', reason: 'trigger not rendered at captured viewports', states: [{ id: 'closed' }],
		});
		expect(components.some(node => node.reason === 'trigger activation failed')).toBe(false);
		expect(page.viewportSize()).toEqual({ width: desktop.width, height: desktop.height });
		expect(await page.locator('[aria-expanded="true"]').count()).toBe(0);

		// Replay captured markup without the source runtime, including a nested
		// click target inside the panel's non-button dismissal control.
		await page.locator('script').evaluateAll(scripts => scripts.forEach(script => script.remove()));
		const output = wireCapturedComponents(await page.content(), components);
		await page.setViewportSize({ width: mobile.width, height: mobile.height });
		await page.setContent(output);
		const closedPanel = await page.evaluate(html => new DOMParser().parseFromString(html, 'text/html').getElementById('search-form')!.outerHTML, search.states.find(state => state.id === 'closed')!.html);
		await page.locator('#search-toggle').click();
		expect(await page.locator('#search-toggle').getAttribute('aria-expanded')).toBe('true');
		expect(await page.locator('.search-form__lightbox').isVisible()).toBe(true);
		await page.locator('.search-form__lightbox-close span').click();
		expect(await page.locator('#search-toggle').getAttribute('aria-expanded')).toBe('false');
		expect(await page.locator('#search-form').evaluate(panel => panel.outerHTML)).toBe(closedPanel);
		// The replacement panel must resolve again on subsequent interactions.
		await page.locator('#search-toggle').click();
		await page.locator('.search-form__lightbox-close span').click();
		expect(await page.locator('#search-toggle').getAttribute('aria-expanded')).toBe('false');
	}
});

// One browser pass, approximately three seconds.
it('records a disclosure trigger as it is while its panel is open, and replays it', async ({ newPage }) => {
	const page = await newPage({ viewport: { width: 1440, height: 900 } });
	await page.setContent(`<style>#samples > :nth-child(n+3) { display:none } #samples.every > * { display:block }</style>
		<main><div id="samples"><p>One</p><p>Two</p><p>Three</p><p>Four</p></div>
		<button id="relabelled" aria-expanded="false" aria-controls="samples">See every sample</button>
		<button id="plain" aria-expanded="false" aria-controls="notes">Notes</button><div id="notes" hidden>Notes text</div>
		<button id="rerendered" aria-expanded="false" aria-controls="extras">Show extras</button><div id="extras" hidden>Extras text</div></main>
		<script>
			const press = (button, apply) => button.addEventListener('click', () => {
				const open = button.getAttribute('aria-expanded') !== 'true';
				button.setAttribute('aria-expanded', String(open));
				apply(open);
			});
			const relabelled = document.getElementById('relabelled');
			press(relabelled, open => {
				document.getElementById('samples').classList.toggle('every', open);
				relabelled.toggleAttribute('data-pressed', open);
				relabelled.innerHTML = open ? 'See <b>fewer</b> samples' : 'See every sample';
			});
			press(document.getElementById('plain'), open => { document.getElementById('notes').hidden = !open; });
			// Each press puts a new element in this trigger's place.
			const rerender = button => press(button, open => {
				document.getElementById('extras').hidden = !open;
				const next = button.cloneNode();
				next.textContent = open ? 'Hide extras' : 'Show extras';
				button.replaceWith(next);
				rerender(next);
			});
			rerender(document.getElementById('rerendered'));
		</script>`);
	const baseline = await snapshotComponents(page);
	const components = await withReadOnlyProbes(page, () => exploreComponents(page, baseline));
	const trigger = (selector: string, id: string) => components.find(node => node.selector === selector)!.states.find(state => state.id === id)!.html.split('</button>')[0]!.replace(/ data-lib-[\w-]+="[^"]*"/g, '');
	expect(components.map(node => node.status)).toEqual(['captured', 'captured', 'captured']);
	expect(trigger('#relabelled', 'closed')).toBe('<button id="relabelled" aria-expanded="false" aria-controls="samples">See every sample');
	expect(trigger('#relabelled', 'open')).toBe('<button id="relabelled" aria-expanded="true" aria-controls="samples" data-pressed="">See <b>fewer</b> samples');
	expect(trigger('#plain', 'open')).toBe('<button id="plain" aria-expanded="true" aria-controls="notes">Notes');
	expect(trigger('#rerendered', 'open')).toBe('<button id="rerendered" aria-expanded="true" aria-controls="extras">Hide extras');

	await page.locator('script').evaluateAll(scripts => scripts.forEach(script => script.remove()));
	await page.setContent(wireCapturedComponents(await page.content(), components));
	const relabelled = page.locator('#relabelled');
	const shown = async () => [await relabelled.textContent(), await relabelled.getAttribute('data-pressed'), await page.locator('#samples p:visible').count()];
	const seen = [await shown()];
	for (let press = 0; press < 3; press++) { await relabelled.click(); seen.push(await shown()); }
	const closed = ['See every sample', null, 2];
	const open = ['See fewer samples', '', 4];
	expect(seen).toEqual([closed, open, closed, open]);
});

it('does not wait for missing baseline controls before exploring the next component', async ({ newPage }) => {
	const page = await newPage({ viewport: { width: 1440, height: 900 } });
	page.setDefaultTimeout(5_000);
	await page.setContent(`<header><details id="retired"><summary>Old menu</summary></details></header>
		<details id="missing-control"><summary>Removed control</summary></details>
		<details id="faq"><summary>Question?</summary>Answer</details>`);
	const baseline = await snapshotComponents(page);
	// A runtime update between baseline serialization and the probe removes
	// a component root and, separately, the trigger of a still-mounted root.
	await page.evaluate(() => {
		document.querySelector('#retired')!.remove();
		document.querySelector('#missing-control summary')!.remove();
	});
	const started = Date.now();
	const components = await withReadOnlyProbes(page, () => exploreComponents(page, baseline, 'header, header *'));
	expect(Date.now() - started).toBeLessThan(4_000);
	expect(components).toMatchObject([
		{ selector: '#retired', status: 'unsupported', reason: 'interaction probe region excluded', states: [{ id: 'closed' }] },
		{ selector: '#missing-control', status: 'partial', reason: 'trigger not rendered at captured viewports', states: [{ id: 'closed' }] },
		{ selector: '#faq', status: 'captured', states: [{ id: 'closed' }, { id: 'open' }] },
	]);
});

// About three seconds: exploration stops itself, so its caller's budget survives.
it('stops before its deadline, keeping finished components and marking the rest partial', async ({ newPage }) => {
	const page = await newPage({ viewport: { width: 1440, height: 900 } });
	await page.setContent(`<main>${Array.from({ length: 8 }, (_, index) => `<button id="b${index}" aria-expanded="false" aria-controls="p${index}">Question</button><div id="p${index}" hidden>Answer ${index}</div>`).join('')}</main>
		<script>for (const button of document.querySelectorAll('button')) button.onclick = () => {
			const open = button.getAttribute('aria-expanded') !== 'true';
			button.setAttribute('aria-expanded', String(open));
			document.getElementById(button.getAttribute('aria-controls')).hidden = !open;
		};</script>`);
	const baseline = await snapshotComponents(page);
	const recorded: Awaited<ReturnType<typeof exploreComponents>> = [];
	const components = await exploreComponents(page, baseline, undefined, [], { deadline: Date.now() + 2_500, components: recorded });
	expect(components[0]).toMatchObject({ selector: '#b0', status: 'captured' });
	expect(components[0]!.states.map(state => state.id)).toEqual(['closed', 'open']);
	expect(components.at(-1)).toMatchObject({ selector: '#b7', status: 'partial', reason: 'component exploration limit' });
	expect(recorded).toEqual(components);
	expect(await page.locator('[aria-expanded="true"]').count()).toBe(0);
});

// A loaded browser hydrates slowly: an initially open FAQ toggle is still
// settling when exploration reaches it, and closing it uses the same
// activation budget and fallback as opening a closed disclosure.
it('closes an initially open disclosure whose toggle settles slowly', async ({ newPage }) => {
	const page = await newPage({ viewport: { width: 1440, height: 900 } });
	await page.setContent(`<style>@keyframes settle { from { transform: translateX(0) } to { transform: translateX(200px) } } #faq { animation: settle 1.5s linear }</style>
		<main><div id="faq" role="button" tabindex="0" aria-expanded="true" aria-controls="answer">Question?</div><div id="answer">Answer</div></main>
		<script>document.getElementById('faq').onclick = event => {
			const open = event.currentTarget.getAttribute('aria-expanded') !== 'true';
			event.currentTarget.setAttribute('aria-expanded', String(open));
			document.getElementById('answer').hidden = !open;
		};</script>`);
	const baseline = await snapshotComponents(page);
	const [component] = await withReadOnlyProbes(page, () => exploreComponents(page, baseline));
	expect(component).toMatchObject({ selector: '#faq', kind: 'disclosure', initial: 'open', status: 'captured' });
	expect(component!.states.map(state => state.id)).toEqual(['open', 'closed']);
});

// A collapse library given a custom button keeps its own trigger, empty and
// undisplayed: only that one names the panel. One browser pass, about 5 s.
it('proves and replays the visible control of a disclosure whose declared trigger is not rendered', async ({ newPage }) => {
	const page = await newPage({ viewport: { width: 390, height: 844 } });
	await page.setContent(`<main><article><h2>Starter</h2><button type="button" id="order">Order</button><div>
		<div><span id="stand-in" role="button" aria-expanded="false" aria-controls="extras" style="display:none"></span>
			<div id="extras" role="region" style="height:0;overflow:hidden;transition:height .5s"><p>Order by mail</p></div></div>
		<div><button type="button" aria-label="Note" aria-expanded="false">?</button><button type="button" aria-label="Extras" aria-expanded="false"><svg width="20" height="20"></svg></button>
			<button type="button" id="buy">Buy</button><a href="#terms" role="button" aria-expanded="false">Terms</a></div>
		<p id="note" hidden>Per person</p></div></article></main>
		<script>
			window.clicked = [];
			document.addEventListener('click', event => clicked.push(event.target.closest('button,a')?.getAttribute('aria-label') ?? event.target.id));
			const toggle = (label, show) => document.querySelector('[aria-label="' + label + '"]').onclick = event => {
				const open = event.currentTarget.getAttribute('aria-expanded') !== 'true';
				event.currentTarget.setAttribute('aria-expanded', String(open));
				show(open);
			};
			toggle('Note', open => { document.getElementById('note').hidden = !open; });
			toggle('Extras', open => { document.getElementById('extras').style.height = open ? '60px' : '0'; });
		</script>`);
	const authored = await page.locator('main').innerHTML();
	const baseline = await snapshotComponents(page);
	// As in a full capture, learned geometry holds the panel's closed height.
	const fluid = await captureFluidBaseline(page, 'data-blocks-engine-capture-fluid-id');
	await page.locator('#extras').evaluate(panel => panel.setAttribute('data-blocks-engine-capture-fluid-id', 'phone-0'));
	await fluid.evaluate(state => { state.bind(); state.activate([{ id: 'phone-0', property: 'height', css: '0px', segmented: false }], 'data-blocks-engine-capture-fluid-segment', 390); });
	const [component] = await withReadOnlyProbes(page, () => exploreComponents(page, baseline));
	expect(component).toMatchObject({ selector: '#stand-in', status: 'captured', control: { panel: 'extras', depth: 2 } });
	expect(await page.locator(component!.control!.selector).getAttribute('aria-label')).toBe('Extras');
	expect(component!.transitions).toMatchObject([
		{ from: 'closed', to: 'open', trigger: { selector: component!.control!.selector } },
		{ from: 'open', to: 'closed', trigger: { selector: component!.control!.selector } },
	]);
	// The neighbour was tried and put back; links and plain action buttons were never clicked.
	expect(new Set(await page.evaluate(() => (window as unknown as { clicked: string[] }).clicked))).toEqual(new Set(['Note', 'Extras']));
	expect(await page.locator('[aria-expanded="true"]').count()).toBe(0);
	expect(await page.locator('#note').isVisible()).toBe(false);

	await page.setContent(wireCapturedComponents(`<html><body><main>${authored}</main></body></html>`, [component!]));
	const control = page.getByRole('button', { name: 'Extras' });
	const state = async () => [await control.getAttribute('aria-expanded'), await page.locator('#extras').evaluate(panel => panel.getBoundingClientRect().height > 8)];
	await page.getByRole('button', { name: 'Note' }).click();
	expect(await state()).toEqual(['false', false]);
	for (const activate of [() => control.click(), () => control.press('Enter'), () => control.press('Space')]) {
		await activate();
		expect(await state()).toEqual(['true', true]);
		await activate();
		expect(await state()).toEqual(['false', false]);
	}
});
