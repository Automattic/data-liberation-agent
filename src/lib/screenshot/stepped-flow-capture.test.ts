import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureWebsite } from '../../index.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { resolveInteractionComponents, type ComponentPage } from '../captured-interactions.js';
import type { InteractionStatesReport } from './interaction-capture.js';
import { captureSteppedFlows } from './stepped-flow-capture.js';

const skipBrowser = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );

/** One question at a time from script state: no form, and nothing selected at rest. */
const questions = ( next: string ) => `<!doctype html><main><h1>Garden planner</h1><div id="planner"></div></main><script>
const steps = {
  light: ['How much sun is there?', ['Full sun', 'Shade']],
  soil: ['What is the soil like?', ['Sandy', 'Clay', 'Loam']],
  pond: ['How deep is the pond?', ['Shallow', 'Deep']],
};
const root = document.getElementById('planner');
let total = 0;
function show(id, number) {
  const [question, options] = steps[id];
  root.innerHTML = '<section><p>Step ' + number + '</p><h2>' + question + '</h2><div role="radiogroup" aria-label="' + question + '">' +
    options.map(option => '<button type="button" role="radio" aria-checked="false">' + option + '</button>').join('') +
    '</div>' + (number > 1 ? '<button type="button" class="b">Back</button>' : '') + '<button type="button" class="a" disabled>Continue</button></section>';
  const radios = [...root.querySelectorAll('[role=radio]')];
  let chosen = -1;
  radios.forEach((radio, index) => radio.onclick = () => {
    chosen = index;
    radios.forEach(other => other.setAttribute('aria-checked', String(other === radio)));
    root.querySelector('.a').disabled = false;
  });
  if (number > 1) root.querySelector('.b').onclick = () => { total = 0; show('light', 1); };
  root.querySelector('.a').onclick = () => {
    total += chosen;
    const following = (${ next })(id, chosen);
    if (following) return show(following, number + 1);
    root.innerHTML = '<section><h2>' + (total ? 'Plant ferns' : 'Plant lavender') + '</h2><p>Score ' + total + '</p><button type="button">Start again</button></section>';
  };
}
show('light', 1);
</script>`;
const linear = questions( `id => id === 'light' ? 'soil' : undefined` );
const branching = questions( `(id, chosen) => id === 'light' ? (chosen ? 'pond' : 'soil') : undefined` );

/** Plain buttons as answers, and choosing one advances after a moment, though a Next is offered too. */
const immediate = `<!doctype html><main><div id="finder"></div></main><script>
const asks = [['Where will it stand?', ['Indoors', 'Outdoors']], ['How often do you water?', ['Daily', 'Weekly']], ['Which size?', ['Small', 'Large']]];
let at = 0;
const draw = () => {
  finder.innerHTML = at < asks.length ? '<h2>' + asks[at][0] + '</h2><div>' + asks[at][1].map(text => '<button type="button">' + text + '</button>').join('') + '</div><button type="button" class="p"' + (at ? '' : ' disabled') + '>Previous</button><button type="button" class="n" disabled>Next</button>'
    : '<h2>Try a fern</h2><p><button type="button">Again</button> <button type="button">See all</button></p>';
  finder.querySelectorAll('div button').forEach(button => button.onclick = () => { finder.querySelector('.n').disabled = false; setTimeout(() => { at++; draw(); }, 350); });
  const next = finder.querySelector('.n'); if (next) next.onclick = () => { at++; draw(); };
  const previous = finder.querySelector('.p'); if (previous) previous.onclick = () => { at--; draw(); };
};
draw();
</script>`;

const form = `<!doctype html><main><form id="booking" action="/book" method="post">
  <fieldset><legend>Your visit</legend><button type="button" id="dates">Choose dates</button><label id="arrival" hidden>Arrival <input name="arrival" type="date" required></label><label>Guests <input name="guests" type="number" min="1" required></label><label>Room <select name="room"><option value="">Choose</option><option>North</option><option>South</option></select></label></fieldset>
  <fieldset hidden><legend>Your details</legend><label>Name <input name="name" required></label><label>Postcode <input name="zip" pattern="[0-9]{5}" required></label><label>Email <input name="email" type="email" required></label></fieldset>
  <fieldset hidden><legend>Anything else</legend><label>Notes <textarea name="notes"></textarea></label></fieldset>
  <button type="button" id="back" hidden>Back</button><button type="button" id="next">Next</button><button type="submit" id="send" hidden>Send request</button>
</form></main><script>
const sets = [...document.querySelectorAll('fieldset')]; let at = 0;
const go = to => { at = to; sets.forEach((set, index) => set.hidden = index !== at); back.hidden = !at; next.hidden = at === 2; send.hidden = at !== 2; };
dates.onclick = () => { arrival.hidden = false; dates.hidden = true; };
next.onclick = () => { if (!arrival.hidden && [...sets[at].elements].every(field => field.reportValidity())) { fetch('/draft', { method: 'POST', body: new FormData(booking) }); go(at + 1); } };
back.onclick = () => go(at - 1);
booking.addEventListener('submit', () => { document.title = 'submitted'; });
</script>`;

const ordinary = `<!doctype html><main>
  <section><div role="tablist"><button role="tab" aria-selected="true">Shipping</button><button role="tab" aria-selected="false">Returns</button></div><div id="panel">Ships in two days.</div><button type="button" id="more">More</button></section>
  <section><fieldset><legend>Size</legend><label><input type="radio" name="size" checked>Small</label><label><input type="radio" name="size">Large</label></fieldset><button type="button" id="add">Add to basket</button><output></output></section>
  <section><label>Email <input id="email" type="email"></label><button type="button" id="join" disabled>Join</button></section>
</main><script>
document.querySelectorAll('[role=tab]').forEach(tab => tab.onclick = () => { panel.textContent = tab.textContent + ' details'; });
more.onclick = () => { panel.textContent += ' And more.'; };
add.onclick = () => { document.querySelector('output').textContent = 'Added'; };
email.oninput = () => { join.disabled = !email.value; };
join.onclick = () => { join.parentElement.innerHTML = '<p>Thank you</p>'; };
</script>`;

it.skipIf( skipBrowser )( 'records every step and several results of a flow whose steps replace each other', async ( { newContext, serve } ) => {
	const { origin } = await serve( ( _request, response ) => { response.setHeader( 'content-type', 'text/html' ); response.end( linear ); } );
	const context = await newContext();
	await installProbeIntrinsics( context );
	const page = await context.newPage();
	await page.goto( origin );
	const before = await page.content();
	const [ flow, ...others ] = await captureSteppedFlows( page );
	expect( others ).toEqual( [] );
	expect( flow ).toMatchObject( { kind: 'stepped-flow', selector: '#planner', status: 'captured', initial: 'step-1', steppedFlow: { coverage: 'complete', replay: 'unsupported' } } );
	const { steps, ends } = flow!.steppedFlow!;
	expect( steps.map( step => [ step.headings, step.controls.map( control => control.label ), step.advance?.label, step.advance?.enabledByAnswer, step.back?.label ] ) ).toEqual( [
		[ [ 'How much sun is there?' ], [ 'Full sun', 'Shade' ], 'Continue', true, undefined ],
		[ [ 'What is the soil like?' ], [ 'Sandy', 'Clay', 'Loam' ], 'Continue', true, 'Back' ],
	] );
	expect( ends.map( end => end.kind ) ).toEqual( ends.map( () => 'screen' ) );
	expect( ends.flatMap( end => end.reachedBy ) ).toEqual( expect.arrayContaining( [ [ [ 'Full sun' ], [ 'Sandy' ] ], [ [ 'Shade' ], [ 'Loam' ] ] ] ) );
	const html = ( id: string ) => flow!.states.find( state => state.id === id )!.html;
	expect( html( 'step-2' ) ).toContain( 'What is the soil like?' );
	expect( html( ends[ 0 ]!.id ) ).toContain( 'Plant lavender' );
	expect( ends.some( end => html( end.id ).includes( 'Plant ferns' ) ) ).toBe( true );
	expect( flow!.transitions ).toContainEqual( { from: 'step-1', to: 'step-2', trigger: { selector: steps[ 0 ]!.advance!.selector, action: 'click' } } );
	// The walk uses its own document.
	expect( await page.content() ).toBe( before );
}, 60_000 );

it.skipIf( skipBrowser )( 'records a multi-step form up to its submit control and sends nothing', async ( { newContext, serve } ) => {
	const writes: string[] = [];
	const { origin } = await serve( ( request, response ) => {
		if ( request.method !== 'GET' ) writes.push( `${ request.method } ${ request.url }` );
		response.setHeader( 'content-type', 'text/html' ); response.end( form );
	} );
	const page = await ( await newContext() ).newPage();
	await page.goto( origin );
	const blocked: string[] = [];
	const [ flow ] = await captureSteppedFlows( page, { record: diagnostic => blocked.push( diagnostic.reason ) } );
	expect( flow!.steppedFlow!.coverage ).toBe( 'complete' );
	expect( flow!.steppedFlow!.steps.map( step => step.controls.map( control => [ control.label, control.type, control.name, control.required ] ) ) ).toEqual( [
		[ [ 'Guests', 'number', 'guests', true ], [ 'Room', 'select', 'room', undefined ] ],
		[ [ 'Name', 'text', 'name', true ], [ 'Postcode', 'text', 'zip', true ], [ 'Email', 'email', 'email', true ] ],
		[ [ 'Notes', 'textarea', 'notes', undefined ] ],
	] );
	expect( flow!.steppedFlow!.steps[ 0 ]!.controls[ 1 ]!.options ).toEqual( [ 'Choose', 'North', 'South' ] );
	expect( flow!.steppedFlow!.ends ).toMatchObject( [ { kind: 'submit', submit: { selector: '#send', label: 'Send request' } } ] );
	expect( writes ).toEqual( [] );
	expect( blocked ).toContain( 'POST /draft blocked during stepped-flow probing' );
}, 60_000 );

it.skipIf( skipBrowser )( 'follows answers that advance by themselves, reports answer-dependent steps as partial, and ordinary controls not at all', async ( { newContext } ) => {
	const page = await ( await newContext() ).newPage();
	let body = branching;
	await page.context().route( 'https://flow.test/**', route => route.fulfill( { contentType: 'text/html', body } ) );
	await page.goto( 'https://flow.test/' );
	const [ flow ] = await captureSteppedFlows( page );
	expect( flow ).toMatchObject( { status: 'partial', steppedFlow: { coverage: 'partial' } } );
	expect( flow!.reason ).toContain( 'depend on the answers' );
	expect( flow!.steppedFlow!.steps.map( step => step.headings[ 0 ] ).sort() ).toEqual( [ 'How deep is the pond?', 'How much sun is there?', 'What is the soil like?' ] );

	const cut = Date.now();
	await captureSteppedFlows( page, { maxDriveMs: 1_000 } );
	expect( Date.now() - cut ).toBeLessThan( 3_000 );

	body = immediate;
	await page.goto( 'https://flow.test/immediate' );
	const [ quick ] = await captureSteppedFlows( page );
	expect( quick!.steppedFlow ).toMatchObject( { coverage: 'complete', ends: [ { kind: 'screen' } ] } );
	expect( quick!.steppedFlow!.steps.map( step => [ step.headings[ 0 ], step.advancesOnAnswer, step.advance, step.back?.label ] ) ).toEqual( [
		[ 'Where will it stand?', true, undefined, undefined ], [ 'How often do you water?', true, undefined, 'Previous' ], [ 'Which size?', true, undefined, 'Previous' ],
	] );

	body = ordinary;
	await page.goto( 'https://flow.test/ordinary' );
	expect( await captureSteppedFlows( page ) ).toEqual( [] );
}, 60_000 );

it.skipIf( skipBrowser )( 'ships the steps as evidence and names the flow the copy cannot run', async ( { serve } ) => {
	const { origin } = await serve( ( _request, response ) => { response.setHeader( 'content-type', 'text/html' ); response.end( linear ); } );
	const url = `${ origin }/`, outputDir = mkdtempSync( join( tmpdir(), 'stepped-flow-' ) );
	try {
		await captureWebsite( { url, outputDir, captureImages: false, trustedOrigins: [ url ], learnFluid: false }, {
			findAdapter: () => ( { id: 'default', detect: () => true, discover: async () => ( { urls: [ { url } ] } ) } ),
		} );
		const report = resolveInteractionComponents( JSON.parse( readFileSync( join( outputDir, 'interaction-states.json' ), 'utf8' ) ) as { pages: Array<Omit<InteractionStatesReport, 'components'> & ComponentPage> } );
		const components = report.pages[ 0 ]!.components!;
		expect( components.filter( component => component.kind === 'stepped-flow' ).map( component => component.steppedFlow!.steps.length ) ).toEqual( [ 2 ] );
		// The first question is part of the flow, not a second, separate choice group.
		expect( components.filter( component => component.kind === 'choice-group' ) ).toEqual( [] );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		const losses = JSON.stringify( receipt ).match( /stepped flow #planner \(2 steps[^"]*/g );
		expect( losses?.[ 0 ] ).toContain( 'ships as its static first step' );
		expect( JSON.stringify( receipt ) ).not.toContain( 'choice group' );
	} finally { rmSync( outputDir, { recursive: true, force: true } ); }
}, 120_000 );
