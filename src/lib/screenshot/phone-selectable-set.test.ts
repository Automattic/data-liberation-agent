import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { postBaselineSteps, createPostBaselineState, type PostBaselineContext } from './post-baseline-steps.js';
import { INTERACTION_STATES_SCHEMA } from '../diagnostics/schemas.js';

it('records a picker hidden at the capture width without displacing the wide picker', async ({ newContext }) => {
	const page = await (await newContext({ viewport: { width: 1200, height: 800 } })).newPage();
	await page.context().route('https://example-bakery.test/', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
<style>@media(min-width:701px){#sizes{display:none}}</style>
<main><section><div id="kinds"><button aria-pressed="true">Bread</button><button aria-pressed="false">Cake</button></div>
<div id="sizes"><button aria-pressed="false">Small</button><button aria-pressed="false">Large</button></div>
<div id="result">Initial bakery selection</div></section></main><script>
const result = document.querySelector('#result');
for (const group of document.querySelectorAll('#kinds,#sizes')) {
 const buttons = Array.from(group.querySelectorAll('button'));
 buttons.forEach((button, index) => button.onclick = () => {
  buttons.forEach(peer => peer.setAttribute('aria-pressed', String(peer === button)));
  result.textContent = ['Freshly baked rolls', 'A large toasted loaf with sesame seeds, roasted garlic and a crisp sourdough crust'][index] + ' ' + button.textContent;
 });
}
if (matchMedia('(max-width:700px)').matches) document.querySelector('#sizes button:nth-child(2)').click();
else document.querySelector('#kinds button').click();
</script>` }));
	await page.goto('https://example-bakery.test/');
	const state = createPostBaselineState();
	state.interactions = { schema: INTERACTION_STATES_SCHEMA, sourceUrl: page.url(), viewport: page.viewportSize()!, capturedAt: '', states: [] };
	const context = { page, state, entry: {}, componentBaseline: {}, scriptedLinkSignatures: [], isDesktop: true, viewport: { id: 'desktop', ...page.viewportSize()! }, reflowPhoneViewport: { width: 390, height: 800 } } as PostBaselineContext;
	await postBaselineSteps.find(step => step.id === 'selectable')!.run(context);
	const observed = state.interactions.states.filter(record => record.status === 'captured').map(record => record.trigger.label);
	expect(observed, JSON.stringify(state.interactions.states.map(({kind,status,error,trigger}) => ({kind,status,error,trigger})))).toEqual(['Bread', 'Cake', 'Small', 'Large']);
	expect(page.viewportSize()?.width).toBe(1200);
	expect(await page.locator('#result').textContent()).toBe('Freshly baked rolls Bread');
}, 20_000);
