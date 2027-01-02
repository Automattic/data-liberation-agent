import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import type { Page } from 'playwright';
import { documentCanScroll, settleDocument } from './page-helpers.js';
import { waitForStaticPageQuiet } from './static-page-quiet.js';
import { orElse } from '../failure-class.js';
import { INITIAL_SCROLL_CLASS_ATTRIBUTE } from './initial-document.js';
import { SCROLL_STATES_SCHEMA } from '../diagnostics/schemas.js';

/**
 * Captures scroll-position-driven DOM mutations: a header/logo/etc. that changes
 * CSS class (e.g. a "stuck"/"sticky-animate" style) and/or inline style (e.g. a
 * logo's `max-height`) once the page scrolls past some threshold, then reverts
 * on scroll-up. This is a distinct capture surface from `interaction-capture.ts`
 * (click-triggered dialogs): the trigger here is scroll position, not a click,
 * and the target is usually chrome (header) rather than a dialog/menu.
 *
 * Detection is purely behavioral (drive a real scroll, diff the DOM before and
 * after settling) so it works across builder platforms without any
 * platform-specific selectors or attribute names.
 */

const MAX_CONTAINERS = 6;
const MAX_STYLE_TARGETS_PER_CONTAINER = 4;
const HEADER_BAND_PX = 400;
/** A generous first probe comfortably past virtually any realistic activation offset. */
const PROBE_OFFSET_PX = 200;
/** Refinement offsets tried, in order, only when the generous probe found a change. */
const REFINEMENT_OFFSETS_PX = [ 2, 20, 50, 100 ];
/** Controls pinned to the viewport that only show once the page has scrolled (a "back to top" button). */
const MAX_FLOATING_CONTROLS = 2;
/** Such a control waits for about a screenful, far past any header's activation offset. */
const FLOATING_PROBE_SCREENS = 1.5;
const FLOATING_PROBE_MIN_PX = 1_000;
const FLOATING_SWEEP_STEPS = 10;
const FLOATING_SCROLL_PAUSE_MS = 250;
/** A recorded offset is a multiple of this on every page, so the length of a page does not show in it. */
const FLOATING_THRESHOLD_GRID_PX = 10;
/** How long a control may take to show at one offset of the refinement, unless it was seen to take longer. */
const FLOATING_REVEAL_WAIT_MS = 500;
const FLOATING_REVEAL_POLL_MS = 50;
/** Far enough from the top for a scroll listener to notice, too near for a floating control. */
const FLOATING_RETURN_NUDGE_PX = 40;
/** Extra looks at a control that is still fading. */
const FLOATING_RECHECKS = 6;
/** How long a control may take to answer the return to the top, or to hide itself on its own timer. A time, not a number of looks: a fast host looks often. */
const FLOATING_HIDE_WAIT_MS = 7_000;
/** How long a control is watched for hiding itself on a page that stands still. */
const FLOATING_SELF_HIDE_WAIT_MS = 5_000;
/** Longer than a throttled scroll listener takes to answer. */
const SETTLE_SAMPLE_INTERVAL_MS = 250;
const SETTLE_MAX_WAIT_MS = 1_500;

export interface ScrollStyleTarget {
	selector: string;
	tag: string;
	id?: string;
	/** Per-CSS-property before ("rest", scrollY 0) and after ("scrolled") observed values. */
	properties: Record< string, { rest: string; scrolled: string } >;
}

export interface ScrollToggle {
	status: 'captured';
	target: {
		selector: string;
		tag: string;
		id?: string;
		/** The device document this was observed in, when the route serves one per device. */
		documentScopeClass?: string;
	};
	/** What pressing the control does, when the probe saw it. */
	activate?: 'scroll-top';
	/** How long after it appeared the control hides itself again, when the probe saw it do so. Approximate. */
	hideAfterMs?: number;
	/** Smallest probed scrollY (px) at which the mutation was observed. Approximate. */
	thresholdPx: number;
	classes: { add: string[]; remove: string[] };
	styleTargets: ScrollStyleTarget[];
}

export interface ScrollStatesReport {
	schema: typeof SCROLL_STATES_SCHEMA;
	sourceUrl: string;
	viewport: { width: number; height: number };
	capturedAt: string;
	toggles: ScrollToggle[];
}

interface ContainerSnapshot {
	key: string;
	selector: string;
	tag: string;
	id?: string;
	top: number;
	classList: string[];
	/** Its own `style` attribute. */
	style: string;
	computed: Record< string, string >;
	styleTargets: { selector: string; tag: string; id?: string; styleText: string }[];
}

/** Capture scroll-driven class/style toggles after all baseline page artifacts are complete. */
export async function captureScrollStates(
	page: Page,
	sourceUrl: string
): Promise< ScrollStatesReport > {
	// Scroll anchoring moves the position when a toggle resizes in-flow chrome:
	// a sticky header shrinking past its threshold would be scrolled back under
	// it and flip forever. Each probe must hold the offset it asked for.
	const pinned = await page.addStyleTag( { content: 'html,body{overflow-anchor:none!important}' } ).catch( orElse( null ) );
	try {
		const report = await probeScrollStates( page, sourceUrl );
		const known = new Set( report.toggles.map( ( toggle ) => toggle.target.selector ) );
		const floating = await probeFloatingControls( page ).catch( orElse( [] as ScrollToggle[] ) );
		report.toggles.push( ...floating.filter( ( toggle ) => ! known.has( toggle.target.selector ) ) );
		return report;
	} finally {
		await pinned?.evaluate( ( node ) => ( node as Element ).remove() ).catch( orElse( undefined ) );
	}
}

async function probeScrollStates(
	page: Page,
	sourceUrl: string
): Promise< ScrollStatesReport > {
	const viewport = page.viewportSize() ?? { width: 0, height: 0 };
	const empty: ScrollStatesReport = {
		schema: SCROLL_STATES_SCHEMA,
		sourceUrl,
		viewport,
		capturedAt: new Date().toISOString(),
		toggles: [],
	};
	if ( ! await documentCanScroll( page ) ) return empty;

	const scrollTo = ( y: number ): Promise< void > => scrollPage( page, y );

	let baseline: ContainerSnapshot[];
	try {
		await scrollTo( 0 );
		baseline = await settledSnapshot( page );
	} catch {
		return empty;
	}
	if ( baseline.length === 0 ) return empty;

	let probed: ContainerSnapshot[];
	try {
		await scrollTo( PROBE_OFFSET_PX );
		probed = await settledSnapshot( page );
	} catch {
		await scrollTo( 0 ).catch( orElse( undefined ) );
		return empty;
	}

	const changedKeys = changedContainerKeys( baseline, probed );
	if ( changedKeys.size === 0 ) {
		await scrollTo( 0 ).catch( orElse( undefined ) );
		return empty;
	}

	// Refine the threshold: try smaller offsets in ascending order and keep the
	// smallest one that still reproduces the same set of changed containers.
	// The threshold only says where the change starts: a scroll-linked value
	// (a header darkening with scroll progress) is still partway there, so the
	// scrolled values come from the generous probe.
	let thresholdPx = PROBE_OFFSET_PX;
	for ( const offset of REFINEMENT_OFFSETS_PX ) {
		let sample: ContainerSnapshot[];
		try {
			await scrollTo( offset );
			sample = await settledSnapshot( page );
		} catch {
			break;
		}
		const sampleChanged = changedContainerKeys( baseline, sample );
		const stillReproduces = [ ...changedKeys ].every( ( key ) => sampleChanged.has( key ) );
		if ( stillReproduces ) {
			thresholdPx = offset;
			break;
		}
	}

	// Confirm reversibility: back at the top, the mutation should undo itself.
	// A one-way (irreversible) mutation is not this behavior, so skip.
	let reverted: ContainerSnapshot[];
	try {
		await scrollTo( 0 );
		reverted = await settledSnapshot( page );
	} catch {
		return empty;
	}
	const stillChangedAtTop = changedContainerKeys( baseline, reverted );

	const toggles: ScrollToggle[] = [];
	const byKeyBaseline = new Map( baseline.map( ( entry ) => [ entry.key, entry ] ) );
	const byKeyScrolled = new Map( probed.map( ( entry ) => [ entry.key, entry ] ) );
	for ( const key of changedKeys ) {
		if ( stillChangedAtTop.has( key ) ) continue; // irreversible; not scroll-linked
		const before = byKeyBaseline.get( key );
		const after = byKeyScrolled.get( key );
		if ( ! before || ! after ) continue;

		const toggle = scrollToggle( before, after, thresholdPx );
		if ( toggle ) toggles.push( toggle );
	}

	await dropClassDerivedProperties( page, toggles, byKeyScrolled );
	await dropOverriddenProperties( page, toggles );

	return {
		schema: SCROLL_STATES_SCHEMA,
		sourceUrl,
		viewport,
		capturedAt: new Date().toISOString(),
		toggles: toggles.filter( ( toggle ) =>
			toggle.classes.add.length > 0 || toggle.classes.remove.length > 0 || toggle.styleTargets.length > 0
		),
	};
}

/** The observed difference between a container at rest and scrolled, or null when nothing replayable differs. */
function scrollToggle( before: ContainerSnapshot, after: ContainerSnapshot, thresholdPx: number ): ScrollToggle | null {
	const beforeSet = new Set( before.classList );
	const afterSet = new Set( after.classList );
	const add = after.classList.filter( ( cls ) => ! beforeSet.has( cls ) );
	const remove = before.classList.filter( ( cls ) => ! afterSet.has( cls ) );

	const styleTargets: ScrollStyleTarget[] = [];
	const computedProperties: Record< string, { rest: string; scrolled: string } > = {};
	const computedKeys = new Set( [
		...Object.keys( before.computed ),
		...Object.keys( after.computed ),
	] );
	for ( const property of computedKeys ) {
		const rest = before.computed[ property ] ?? '';
		const scrolled = after.computed[ property ] ?? '';
		if ( rest !== scrolled ) computedProperties[ property ] = { rest, scrolled };
	}
	if ( Object.keys( computedProperties ).length > 0 ) {
		styleTargets.push( {
			selector: ':scope',
			tag: before.tag,
			...( before.id ? { id: before.id } : {} ),
			properties: computedProperties,
		} );
	}
	const afterStyleByKey = new Map(
		after.styleTargets.map( ( target ) => [ target.selector, target ] )
	);
	for ( const beforeTarget of before.styleTargets ) {
		const afterTarget = afterStyleByKey.get( beforeTarget.selector );
		if ( ! afterTarget || afterTarget.styleText === beforeTarget.styleText ) continue;
		const properties = diffInlineStyle( beforeTarget.styleText, afterTarget.styleText );
		if ( Object.keys( properties ).length === 0 ) continue;
		styleTargets.push( {
			selector: beforeTarget.selector,
			tag: beforeTarget.tag,
			...( beforeTarget.id ? { id: beforeTarget.id } : {} ),
			properties,
		} );
	}

	if ( add.length === 0 && remove.length === 0 && styleTargets.length === 0 ) return null;

	return {
		status: 'captured',
		target: { selector: before.selector, tag: before.tag, ...( before.id ? { id: before.id } : {} ) },
		thresholdPx,
		classes: { add, remove },
		styleTargets,
	};
}

/**
 * Controls pinned to the viewport and hidden at rest that scrolling reveals.
 * The header probe cannot see them: they are outside its band, invisible at the
 * top, and wait for far more scroll than a header does.
 */
async function probeFloatingControls( page: Page ): Promise< ScrollToggle[] > {
	if ( ! await documentCanScroll( page ) ) return [];
	const offset = await page.evaluate( ( { screens, min } ) => Math.floor( Math.min(
		document.documentElement.scrollHeight - innerHeight, Math.max( min, innerHeight * screens )
	) ), { screens: FLOATING_PROBE_SCREENS, min: FLOATING_PROBE_MIN_PX } );
	const settled = async (): Promise< Map< string, FloatingSnapshot > > => {
		await settleScroll( page );
		return floating();
	};
	let selectors: string[] | undefined;
	const floating = async () => new Map( ( await snapshotFloating( page, selectors ) ).map( ( entry ) => [ entry.selector, entry ] ) );
	const toggles: ScrollToggle[] = [];
	/** Snapshot at the top once no control `waits` for is shown, or the wait runs out. */
	const atRest = async ( waits: ( entry: FloatingSnapshot ) => boolean ) => {
		await returnToTop( page );
		let now = await settled();
		// A throttled listener can drop the last scroll of the return, so scroll again while one still shows.
		for ( const deadline = performance.now() + FLOATING_HIDE_WAIT_MS; performance.now() < deadline && [ ...now.values() ].some( ( entry ) => entry.shown && entry.control && waits( entry ) ); ) {
			await scrollPage( page, FLOATING_RETURN_NUDGE_PX );
			await page.waitForTimeout( FLOATING_SCROLL_PAUSE_MS );
			await scrollPage( page, 0 );
			now = await settled();
		}
		return now;
	};
	/** How long a control took to leave its resting state at an offset, or null when it kept it for the whole wait. */
	const revealedAfter = async ( before: FloatingSnapshot, y: number, waitMs: number ): Promise< number | null > => {
		await scrollPage( page, y );
		for ( const start = performance.now(); ; await page.waitForTimeout( FLOATING_REVEAL_POLL_MS ) ) {
			// Read the clock first: a slow look must not end the wait before it began.
			const waited = performance.now() - start;
			const now = ( await floating() ).get( before.selector );
			if ( now?.shown || now?.classList.join( ' ' ) !== before.classList.join( ' ' ) ) return waited;
			if ( waited >= waitMs ) return null;
		}
	};
	/**
	 * The deepest grid offset a control stays hidden at. The sweep does not wait
	 * for a late control, so its offset can be steps too deep: step back until
	 * the control stays hidden for a long wait, then go down the grid. Called
	 * with the control at rest. Showing it is the expensive part (it may hide
	 * only seconds later), so a prompt control is shown once.
	 */
	const settledThreshold = async ( before: FloatingSnapshot, sweptAt: number ): Promise< number > => {
		const grid = ( y: number ) => Math.max( 0, Math.floor( y / FLOATING_THRESHOLD_GRID_PX ) * FLOATING_THRESHOLD_GRID_PX );
		const step = Math.max( FLOATING_THRESHOLD_GRID_PX, offset / FLOATING_SWEEP_STEPS );
		let hidden = grid( sweptAt ), waitMs = FLOATING_REVEAL_WAIT_MS, end = Math.min( offset, sweptAt + step );
		while ( hidden > 0 ) {
			const late = await revealedAfter( before, hidden, SETTLE_MAX_WAIT_MS );
			if ( late === null ) break;
			waitMs = Math.max( waitMs, late + FLOATING_SCROLL_PAUSE_MS );
			end = hidden;
			hidden = grid( hidden - step );
			if ( ( await atRest( ( entry ) => entry.selector === before.selector ) ).get( before.selector )?.shown !== false ) return hidden;
		}
		for ( let y = hidden + FLOATING_THRESHOLD_GRID_PX; y < end && await revealedAfter( before, y, waitMs ) === null; y += FLOATING_THRESHOLD_GRID_PX ) hidden = y;
		return hidden;
	};
	/**
	 * How long a control stays in its scrolled state on a page that does not
	 * scroll any more, or null when it keeps it. Called right after one scroll from rest
	 * to where it shows. Its classes are read, as they change before it has faded out.
	 */
	const hidesAfter = async ( selector: string ): Promise< number | null > => {
		const resting = restingClasses.get( selector );
		let seen = false;
		for ( let start = performance.now(); ; await page.waitForTimeout( FLOATING_REVEAL_POLL_MS ) ) {
			const waited = performance.now() - start;
			const now = ( await floating() ).get( selector );
			const scrolled = now !== undefined && now.classList.join( ' ' ) !== resting;
			if ( seen && ! scrolled ) return Math.round( waited / FLOATING_REVEAL_POLL_MS ) * FLOATING_REVEAL_POLL_MS;
			if ( ! seen && scrolled ) {
				seen = true;
				start = performance.now();
				continue;
			}
			if ( waited >= ( seen ? FLOATING_SELF_HIDE_WAIT_MS : SETTLE_MAX_WAIT_MS ) ) return null;
		}
	};
	const restingClasses = new Map< string, string >();
	try {
		// Capture has scrolled this page before: a control can still be shown from that.
		// The sweep could only find a closed menu or its full-screen overlay to discard it.
		// Anything else without a box yet measures zero and stays in.
		const rest = [ ...( await atRest( ( entry ) => entry.scrolledClass ) ).values() ].filter( ( entry ) => ! entry.shown && entry.control );
		if ( rest.length === 0 ) return [];
		selectors = rest.map( ( entry ) => entry.selector );
		for ( const entry of rest ) restingClasses.set( entry.selector, entry.classList.join( ' ' ) );
		// One sweep down, as a visitor scrolls. A control appears promptly but
		// can fade out slowly, so its threshold is only read on the way down:
		// the deepest offset still without it, which the replay must pass.
		const hiddenAt = new Map< string, number >();
		// A control can hide itself on a timer before the sweep ends, and the
		// look after it then finds it fading out: remember it with its classes.
		const reclassed = ( entry?: FloatingSnapshot ) => !! entry?.shown && entry.classList.join( ' ' ) !== restingClasses.get( entry.selector );
		const shownAs = new Map< string, FloatingSnapshot >();
		for ( let step = 1; step <= FLOATING_SWEEP_STEPS; step++ ) {
			const y = Math.floor( offset * step / FLOATING_SWEEP_STEPS );
			await scrollPage( page, y );
			await page.waitForTimeout( FLOATING_SCROLL_PAUSE_MS );
			if ( step < FLOATING_SWEEP_STEPS ) for ( const [ selector, entry ] of await floating() ) {
				// Hidden again after it was shown says nothing about where it appears.
				if ( ! entry.shown && ! shownAs.has( selector ) ) hiddenAt.set( selector, y );
				if ( reclassed( entry ) ) shownAs.set( selector, entry );
			}
		}
		let scrolled = await settled();
		// Turned visible but still transparent: it is fading in.
		const fadingIn = () => rest.some( ( before ) => {
			const now = scrolled.get( before.selector );
			return now && ! now.shown && now.computed.visibility === 'visible' && Object.entries( now.computed ).some( ( [ property, value ] ) => value !== before.computed[ property ] );
		} );
		for ( let look = 0; look < FLOATING_RECHECKS && fadingIn(); look++ ) scrolled = await settled();
		for ( const [ selector, entry ] of shownAs ) if ( ! reclassed( scrolled.get( selector ) ) ) scrolled.set( selector, entry );
		const revealed = rest.filter( ( { selector } ) => scrolled.get( selector )?.shown && scrolled.get( selector )!.control ).slice( 0, MAX_FLOATING_CONTROLS );
		if ( revealed.length === 0 ) return [];
		const reverted = await atRest( ( entry ) => revealed.some( ( { selector } ) => selector === entry.selector ) );
		for ( const before of revealed ) {
			if ( reverted.get( before.selector )?.shown !== false ) continue; // irreversible
			const toggle = scrollToggle( before, scrolled.get( before.selector )!, hiddenAt.get( before.selector ) ?? 0 );
			if ( ! toggle ) continue;
			// Refining an earlier control showed this one too.
			if ( toggles.length > 0 ) await atRest( ( entry ) => entry.selector === before.selector );
			toggle.thresholdPx = await settledThreshold( before, toggle.thresholdPx );
			toggles.push( toggle );
		}
		await scrollPage( page, offset );
		await settled();
		await dropClassDerivedProperties( page, toggles, scrolled, offset );
		for ( const toggle of toggles ) {
			await scrollBackTo( page, offset );
			await settled();
			if ( await scrollsToTop( page, toggle.target.selector ) ) toggle.activate = 'scroll-top';
			await atRest( ( entry ) => entry.selector === toggle.target.selector );
			await scrollPage( page, offset );
			const hideAfterMs = await hidesAfter( toggle.target.selector );
			if ( hideAfterMs !== null ) toggle.hideAfterMs = hideAfterMs;
		}
		return toggles;
	} finally {
		await scrollPage( page, 0 ).catch( orElse( undefined ) );
	}
}

/** Scrolling to where the page already is fires no event, so a control that has since hidden itself would stay hidden. */
async function scrollBackTo( page: Page, y: number ): Promise< void > {
	await scrollPage( page, y - FLOATING_RETURN_NUDGE_PX );
	await page.waitForTimeout( FLOATING_SCROLL_PAUSE_MS );
	await scrollPage( page, y );
}

/** In steps, as a visitor scrolls: a throttled listener can miss a single jump, or ignore a tiny one. */
async function returnToTop( page: Page ): Promise< void > {
	const from = await page.evaluate( () => window.scrollY );
	for ( const share of from > 0 ? [ 0.6, 0.3, 0.1, 0 ] : [ 0 ] ) {
		await scrollPage( page, Math.floor( from * share ) );
		if ( ! await waitForStaticPageQuiet( page, FLOATING_SCROLL_PAUSE_MS ) ) await page.waitForTimeout( FLOATING_SCROLL_PAUSE_MS );
	}
}

/** Press a revealed control and report whether the page returned to its top. A control holding a link or a field is left alone. */
async function scrollsToTop( page: Page, selector: string ): Promise< boolean > {
	const pressed = await page.evaluate( ( path ) => {
		const element = document.querySelector( path );
		if ( ! element || element.querySelector( 'input,select,textarea,iframe' ) ) return false;
		const links = [ element, ...element.querySelectorAll( '*' ) ].filter( ( node ) => node.matches( 'a[href]' ) );
		if ( links.some( ( link ) => ! link.getAttribute( 'href' )!.startsWith( '#' ) ) ) return false;
		const rect = element.getBoundingClientRect();
		// A consent banner may still cover the control.
		const hit = document.elementsFromPoint( rect.x + rect.width / 2, rect.y + rect.height / 2 ).find( ( node ) => element.contains( node ) );
		if ( ! hit ) return false;
		hit.dispatchEvent( new MouseEvent( 'click', { bubbles: true, cancelable: true, view: window } ) );
		return true;
	}, selector );
	if ( ! pressed ) return false;
	return page.waitForFunction( () => window.scrollY < 5, undefined, { timeout: SETTLE_MAX_WAIT_MS } ).then( () => true, orElse( false ) );
}

interface FloatingSnapshot extends ContainerSnapshot {
	shown: boolean;
	/** Control-sized: a banner or a full-screen layer is not a button. Nor is a modal site menu, which measures zero while closed. */
	control: boolean;
	/** Its classes are not the ones recorded at load. */
	scrolledClass: boolean;
}

async function snapshotFloating( page: Page, selectors?: string[] ): Promise< FloatingSnapshot[] > {
	await ensurePageHelpers( page );
	return page.evaluate( ( { paths, attribute } ) => {
		const pinned = ( element: Element ) => getComputedStyle( element ).position === 'fixed';
		const elements = paths
			? paths.flatMap( ( path ) => document.querySelector( path ) ?? [] )
			: Array.from( document.body.querySelectorAll( '*' ) ).filter( pinned );
		return elements
			.filter( ( element ) => paths || ! elements.some( ( other ) => other !== element && other.contains( element ) ) )
			.map( ( element ) => {
				const selector = window.__dlaPage.selectorPath( element, { stop: document.body, prefix: 'body > ', id: 'target', index: 'if-repeated', escape: 'punctuation' } );
				const style = getComputedStyle( element ), rect = element.getBoundingClientRect();
				return {
					key: selector,
					selector,
					tag: element.tagName.toLowerCase(),
					...( element.id ? { id: element.id } : {} ),
					top: rect.top,
					classList: Array.from( element.classList ),
					style: element.getAttribute( 'style' ) ?? '',
					computed: { display: style.display, visibility: style.visibility, opacity: style.opacity, transform: style.transform, 'pointer-events': style.pointerEvents },
					styleTargets: [],
					shown: style.display !== 'none' && style.visibility === 'visible' && Number( style.opacity ) > 0.01
						&& rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth,
					control: rect.width <= innerWidth / 2 && rect.height <= innerHeight / 2
						&& ! element.matches( '[aria-modal="true"]:has(nav, [role="navigation"], [role="menu"])' ),
					scrolledClass: element.hasAttribute( attribute ) && JSON.parse( element.getAttribute( attribute )! ) !== element.getAttribute( 'class' ),
				};
			} );
	}, { paths: selectors, attribute: INITIAL_SCROLL_CLASS_ATTRIBUTE } );
}

/** A source's `scroll-behavior: smooth` would animate the jump and a snapshot would land mid-scroll. */
async function scrollPage( page: Page, y: number ): Promise< void > {
	await page.evaluate( ( value ) => window.scrollTo( { top: value, behavior: 'instant' } ), y );
}

/**
 * A computed change the toggled classes explain on their own is a consequence of
 * those classes (a header whose height follows a logo the class shrinks), not a
 * value to pin: the materialized class toggle already carries it, at every
 * viewport. Scrolled with transitions frozen, revert only the class change and
 * keep just the properties that do not return to rest.
 *
 * The page may have left the scrolled state by then: a control hides itself on
 * a timer, a throttled listener has not answered yet. The state is then put
 * back from what was `observed` (keyed by selector), classes and own inline
 * style, so a value the script writes itself still does not return to rest.
 */
async function dropClassDerivedProperties( page: Page, toggles: ScrollToggle[], observed: Map< string, ContainerSnapshot >, offset = PROBE_OFFSET_PX ): Promise< void > {
	const probes = toggles.flatMap( ( toggle, index ) => {
		const self = toggle.styleTargets.find( ( target ) => target.selector === ':scope' );
		if ( ! self || ( toggle.classes.add.length === 0 && toggle.classes.remove.length === 0 ) ) return [];
		return [ { index, selector: toggle.target.selector, add: toggle.classes.add, remove: toggle.classes.remove, style: observed.get( toggle.target.selector )?.style ?? '', properties: self.properties } ];
	} );
	if ( probes.length === 0 ) return;
	const frames = () => page.evaluate( () => new Promise< void >( ( resolve ) => requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) ) ) );
	const freeze = await page.addStyleTag( { content: '*,*::before,*::after{transition:none!important;animation:none!important}' } ).catch( orElse( null ) );
	if ( ! freeze ) return;
	let derived: string[][] = probes.map( () => [] );
	try {
		if ( offset > PROBE_OFFSET_PX ) {
			await scrollBackTo( page, offset );
			await page.waitForTimeout( FLOATING_SCROLL_PAUSE_MS );
		} else {
			await scrollPage( page, offset );
		}
		await frames();
		derived = await page.evaluate( ( entries ) => entries.map( ( entry ) => {
			const element = document.querySelector( entry.selector );
			if ( ! element ) return [];
			const attributes = [ 'class', 'style' ].map( ( name ) => [ name, element.getAttribute( name ) ] as const );
			const style = getComputedStyle( element );
			const read = () => Object.fromEntries( Object.keys( entry.properties ).map( ( property ) => [ property, style.getPropertyValue( property ) ] ) );
			let restored: Record< string, string > | undefined;
			if ( ! entry.add.every( ( name ) => element.classList.contains( name ) ) || entry.remove.some( ( name ) => element.classList.contains( name ) ) ) {
				element.setAttribute( 'style', entry.style );
				element.classList.remove( ...entry.remove );
				element.classList.add( ...entry.add );
				restored = read();
			}
			element.classList.remove( ...entry.add );
			element.classList.add( ...entry.remove );
			const reverted = read();
			// A property the state put back here leaves at rest changed for a reason outside the element: keep it.
			const explained = Object.entries( entry.properties )
				.filter( ( [ property, { rest } ] ) => reverted[ property ] === rest && restored?.[ property ] !== rest )
				.map( ( [ property ] ) => property );
			for ( const [ name, value ] of attributes ) {
				if ( value === null ) element.removeAttribute( name );
				else if ( value !== element.getAttribute( name ) ) element.setAttribute( name, value );
			}
			return explained;
		} ), probes );
	} catch {
		// Keep every observed property when the probe cannot run.
	} finally {
		await scrollPage( page, 0 ).catch( orElse( undefined ) );
		await frames().catch( orElse( undefined ) );
		await freeze.evaluate( ( node ) => ( node as Element ).remove() ).catch( orElse( undefined ) );
	}
	probes.forEach( ( probe, position ) => {
		const toggle = toggles[ probe.index ]!;
		const self = toggle.styleTargets.find( ( target ) => target.selector === ':scope' )!;
		for ( const property of derived[ position ] ?? [] ) delete self.properties[ property ];
		if ( Object.keys( self.properties ).length === 0 ) toggle.styleTargets = toggle.styleTargets.filter( ( target ) => target !== self );
	} );
}

/**
 * An inline write the stylesheet overrides with `!important` changes nothing on
 * screen: an image loader restates its crop on every scroll while the capture's
 * own rule sizes the image. Replaying it would script an element that never
 * moves, so keep only the properties whose scrolled value takes effect.
 */
async function dropOverriddenProperties( page: Page, toggles: ScrollToggle[] ): Promise< void > {
	const probes = toggles.flatMap( ( toggle ) => toggle.styleTargets
		.filter( ( target ) => target.selector !== ':scope' )
		.map( ( target ) => ( { toggle, target } ) ) );
	if ( probes.length === 0 ) return;
	const freeze = await page.addStyleTag( { content: '*,*::before,*::after{transition:none!important;animation:none!important}' } ).catch( orElse( null ) );
	if ( ! freeze ) return;
	const overridden = await page.evaluate( ( entries ) => entries.map( ( entry ) => {
		const root = document.querySelector( entry.root );
		const element = root?.querySelector< HTMLElement >( entry.selector.startsWith( '#' ) ? entry.selector : `:scope > ${ entry.selector }` );
		if ( ! root || ! element ) return [];
		// Judge the write where it applies, under the scrolled classes.
		const attributes = [ [ root, 'class', root.getAttribute( 'class' ) ], [ element, 'style', element.getAttribute( 'style' ) ] ] as const;
		root.classList.remove( ...entry.classes.remove );
		root.classList.add( ...entry.classes.add );
		const computed = ( property: string, value: string ): string => {
			const important = /\s*!important$/i;
			element.style.removeProperty( property );
			element.style.setProperty( property, value.replace( important, '' ), important.test( value ) ? 'important' : '' );
			return getComputedStyle( element ).getPropertyValue( property );
		};
		const same = Object.entries( entry.properties ).filter( ( [ property, { rest, scrolled } ] ) => {
			const value = computed( property, scrolled );
			return value !== '' && value === computed( property, rest );
		} ).map( ( [ property ] ) => property );
		for ( const [ node, name, value ] of attributes ) {
			if ( value === null ) node.removeAttribute( name );
			else node.setAttribute( name, value );
		}
		return same;
	} ), probes.map( ( { toggle, target } ) => ( { root: toggle.target.selector, classes: toggle.classes, selector: target.selector, properties: target.properties } ) ) )
		.catch( orElse( [] as string[][] ) );
	await freeze.evaluate( ( node ) => ( node as Element ).remove() ).catch( orElse( undefined ) );
	probes.forEach( ( { toggle, target }, index ) => {
		for ( const property of overridden[ index ] ?? [] ) delete target.properties[ property ];
		if ( Object.keys( target.properties ).length === 0 ) toggle.styleTargets = toggle.styleTargets.filter( ( other ) => other !== target );
	} );
}

function changedContainerKeys(
	before: ContainerSnapshot[],
	after: ContainerSnapshot[]
): Set< string > {
	const afterByKey = new Map( after.map( ( entry ) => [ entry.key, entry ] ) );
	const changed = new Set< string >();
	for ( const entry of before ) {
		const match = afterByKey.get( entry.key );
		if ( ! match ) continue;
		const beforeClasses = new Set( entry.classList );
		const afterClasses = new Set( match.classList );
		const classesDiffer =
			beforeClasses.size !== afterClasses.size ||
			[ ...beforeClasses ].some( ( cls ) => ! afterClasses.has( cls ) );
		const styleByKey = new Map( match.styleTargets.map( ( target ) => [ target.selector, target ] ) );
		const styleDiffers = entry.styleTargets.some(
			( target ) => styleByKey.get( target.selector )?.styleText !== target.styleText
		);
		const computedDiffers =
			JSON.stringify( entry.computed ) !== JSON.stringify( match.computed );
		if ( classesDiffer || styleDiffers || computedDiffers ) changed.add( entry.key );
	}
	return changed;
}

/** Parse two `style="..."` attribute strings and return only the properties that differ. */
function diffInlineStyle(
	before: string,
	after: string
): Record< string, { rest: string; scrolled: string } > {
	const beforeMap = parseInlineStyle( before );
	const afterMap = parseInlineStyle( after );
	const result: Record< string, { rest: string; scrolled: string } > = {};
	const keys = new Set( [ ...beforeMap.keys(), ...afterMap.keys() ] );
	for ( const key of keys ) {
		const restValue = beforeMap.get( key ) ?? '';
		const scrolledValue = afterMap.get( key ) ?? '';
		if ( restValue !== scrolledValue ) result[ key ] = { rest: restValue, scrolled: scrolledValue };
	}
	return result;
}

function parseInlineStyle( styleText: string ): Map< string, string > {
	const map = new Map< string, string >();
	for ( const declaration of styleText.split( ';' ) ) {
		const separator = declaration.indexOf( ':' );
		if ( separator === -1 ) continue;
		const property = declaration.slice( 0, separator ).trim();
		const value = declaration.slice( separator + 1 ).trim();
		if ( property ) map.set( property, value );
	}
	return map;
}

/** Snapshot candidate containers once class/style writes and the transitions they start have settled. */
async function settleScroll( page: Page ): Promise<void> {
	if ( ! await waitForStaticPageQuiet( page, SETTLE_MAX_WAIT_MS ) ) {
		await settleDocument( page, 'scroll-state', { quietMs: SETTLE_SAMPLE_INTERVAL_MS, timeoutMs: SETTLE_MAX_WAIT_MS, animations: true } );
	}
}

async function settledSnapshot( page: Page ): Promise< ContainerSnapshot[] > {
	await settleScroll( page );
	return snapshotContainers( page );
}

async function snapshotContainers( page: Page ): Promise< ContainerSnapshot[] > {
	await ensurePageHelpers(page);
	return page.evaluate(
		( { maxContainers, maxStyleTargets, band } ) => {
			const bodyRootedSelector = (element: Element) => window.__dlaPage.selectorPath(element, { stop: document.body, prefix: 'body > ', id: 'target', index: 'if-repeated', escape: 'punctuation' });
			const relativeSelector = (root: Element, element: Element) => window.__dlaPage.selectorPath(element, { stop: root, id: 'target', index: 'if-repeated', escape: 'punctuation' });

			const inBand = ( element: Element ): boolean => {
				const rect = element.getBoundingClientRect();
				if ( rect.width === 0 || rect.height === 0 ) return false;
				const style = getComputedStyle( element );
				if ( style.display === 'none' || style.visibility === 'hidden' ) return false;
				return rect.top < band;
			};

			const headers = Array.from(
				document.querySelectorAll(
					'header, [class*="header" i], [id*="header" i], nav, [role="banner"]'
				)
			).filter( inBand );

			// Prefer the outer header, but keep nested positioned chrome: many
			// builders restyle an inner absolute bar via a body/html scroll class
			// (the outer wrap's classList never changes).
			const outer = headers.filter(
				( element, index ) =>
					! headers.some(
						( other, otherIndex ) => otherIndex !== index && other.contains( element )
					)
			);
			const nestedChrome: Element[] = [];
			for ( const root of outer ) {
				for ( const child of Array.from( root.querySelectorAll( '*' ) ) ) {
					if ( ! inBand( child ) ) continue;
					const position = getComputedStyle( child ).position;
					if ( position === 'absolute' || position === 'fixed' || position === 'sticky' ) {
						nestedChrome.push( child );
					}
				}
			}
			const filtered = [ ...outer, ...nestedChrome ].slice( 0, maxContainers );

			const chromeComputed = ( element: Element ): Record< string, string > => {
				const style = getComputedStyle( element );
				return {
					position: style.position,
					top: style.top,
					'background-color': style.backgroundColor,
					height: style.height,
					'max-height': style.maxHeight,
					'box-shadow': style.boxShadow,
				};
			};

			return filtered.map( ( element ) => {
				const selector = bodyRootedSelector( element );
				const styleTargets = Array.from( element.querySelectorAll( '[style]' ) )
					.slice( 0, maxStyleTargets )
					.map( ( styled ) => ( {
						selector: relativeSelector( element, styled ),
						tag: styled.tagName.toLowerCase(),
						...( styled.id ? { id: styled.id } : {} ),
						styleText: styled.getAttribute( 'style' ) ?? '',
					} ) );
				return {
					key: selector,
					selector,
					tag: element.tagName.toLowerCase(),
					...( element.id ? { id: element.id } : {} ),
					top: element.getBoundingClientRect().top,
					classList: Array.from( element.classList ),
					style: element.getAttribute( 'style' ) ?? '',
					computed: chromeComputed( element ),
					styleTargets,
				};
			} );
		},
		{ maxContainers: MAX_CONTAINERS, maxStyleTargets: MAX_STYLE_TARGETS_PER_CONTAINER, band: HEADER_BAND_PX }
	);
}
