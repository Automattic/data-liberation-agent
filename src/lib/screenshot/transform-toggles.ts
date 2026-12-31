import type { Page } from 'playwright';
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import { orElse } from '../failure-class.js';
import type { CapturedComponent } from './component-states.js';
import { cancelUnhandledLinks } from './probe-guards.js';

// A card that turns over keeps both faces in the page. The one facing away is
// hidden by `backface-visibility` alone, so no element appears, disappears or
// changes its declared state, and the probes that look for a revealed panel
// see nothing. What activation changes is the transform of the faces' shared
// 3D parent. The relation is proven by pressing the card twice with a real
// pointer: the faces trade places, then return. A script may swing the card
// around each pose long after it turned, so the centre of a small swing is the
// pose, not whatever angle it had when it was read.

const MAX_CARDS = 8;
/** Longest wait for a card to settle on a pose. */
const REST_MS = 8_000;
/** A card that stayed this long within `SWING` of itself is swinging around a pose. */
const SWING_MS = 2_000;
/** Largest spread of a matrix entry over a swing: about six degrees. */
const SWING = 0.1;
/** A swing centred this close to a quarter turn is around that quarter turn. */
const SQUARE_DEG = 6;
/** How long an activation may take to start moving the card. */
const START_MS = 1_000;
const QUIET_MS = 300;
/** Frames a still card was painted unchanged in: a busy page that paints none has not come to rest. */
const QUIET_FRAMES = 12;

/** An element that activation turns between two resting transforms, showing content that faced away. */
export interface TransformToggleEvidence {
	/** Levels up from the element (`selector`) to the one that is activated; 0 is the element itself. */
	depth: number;
	/** CSS transforms at rest: as captured, then once activated. */
	poses: [ string, string ];
}

interface Card { selector: string; trigger: string; depth: number }
interface Pose { transform: string; matrix: number[]; away: string; html: string }

/** Read only: 3D parents holding a face that is turned away, and what a visitor presses to turn them. */
async function turnedCards( page: Page, skip: string | undefined ): Promise< Card[] > {
	return page.evaluate( ( { skip, limit } ) => {
		const faces = ( card: Element ) => Array.from( card.children ).filter( child => getComputedStyle( child ).backfaceVisibility === 'hidden' );
		const cards = Array.from( document.querySelectorAll( 'body *' ) ).filter( card => {
			const style = getComputedStyle( card );
			if ( style.transformStyle !== 'preserve-3d' || card.closest( 'a[href]' ) || skip && card.matches( skip ) || ! window.__dlaPage.visible( card ) ) return false;
			const base = new DOMMatrix( style.transform );
			return faces( card ).some( face => base.multiply( new DOMMatrix( getComputedStyle( face ).transform ) ).m33 < 0 );
		} );
		const path = ( element: Element ) => window.__dlaPage.selectorPath( element, { stop: document.body, prefix: 'body > ', id: 'unique-target' } );
		return cards.slice( 0, limit ).map( card => {
			const pointer = ( element: Element | null ) => element !== null && element !== document.body && getComputedStyle( element ).cursor === 'pointer';
			let trigger = card.closest( 'button,[role="button"],[tabindex]' );
			if ( ! trigger ) for ( trigger = card; pointer( trigger ) && pointer( trigger.parentElement ); ) trigger = trigger.parentElement!;
			// Something that holds several cards is not what turns this one.
			if ( trigger.contains( document.body ) || cards.some( other => other !== card && trigger!.contains( other ) ) ) trigger = card;
			let depth = 0;
			for ( let node = card; node !== trigger; node = node.parentElement! ) depth++;
			return { selector: path( card ), trigger: path( trigger ), depth };
		} );
	}, { skip, limit: MAX_CARDS } );
}

/** The pose the card stands still in or swings around; null if it settles on none. With `startMs`, a still card is given that long to start moving. */
async function restingPose( page: Page, selector: string, budgetMs: number, startMs = 0 ): Promise< Pose | null > {
	return page.evaluate( async ( { selector, budgetMs, startMs, quietMs, quietFrames, swingMs, swing, squareDeg } ) => {
		const number = /-?\d*\.?\d+(?:e[-+]?\d+)?(?![\w]*\()/gi;
		const began = performance.now();
		let samples: Array< { at: number; transform: string; matrix: Float64Array } > = [];
		let since = began;
		let changed = false;
		let frames = 0;
		while ( performance.now() - began < budgetMs ) {
			const card = document.querySelector< HTMLElement >( selector );
			if ( ! card ) return null;
			// The authored function list interpolates as written; a matrix is what a class or rule left.
			const transform = card.style.transform || getComputedStyle( card ).transform;
			const now = performance.now();
			if ( samples.length && transform !== samples.at( -1 )!.transform ) { changed = true; since = now; frames = 0; }
			samples.push( { at: now, transform, matrix: new DOMMatrix( getComputedStyle( card ).transform ).toFloat64Array() } );
			const still = frames >= quietFrames && now - since >= ( changed ? quietMs : Math.max( quietMs, startMs ) );
			samples = samples.filter( sample => now - sample.at <= swingMs );
			const swinging = samples.length >= quietFrames && now - began >= swingMs && samples[ 0 ]!.matrix.every( ( _value, entry ) => {
				const values = samples.map( sample => sample.matrix[ entry ]! );
				const low = Math.min( ...values ), high = Math.max( ...values );
				// A swing keeps crossing its centre; the slow end of a turn passes it once, early.
				const recent = samples.filter( sample => now - sample.at <= swingMs / 2 ).map( sample => sample.matrix[ entry ]! );
				return high - low <= swing && ( high - low < 0.02 || Math.min( ...recent ) <= ( low + high ) / 2 && Math.max( ...recent ) >= ( low + high ) / 2 );
			} );
			if ( still || swinging ) {
				const lists = samples.map( sample => ( sample.transform.match( number ) ?? [] ).map( Number ) );
				let index = 0;
				const pose = still ? transform : transform.replace( number, ( value, offset: number ) => {
					const values = lists.map( list => list[ index ] ?? Number( value ) );
					index++;
					const centre = ( Math.min( ...values ) + Math.max( ...values ) ) / 2;
					const unit = /^[a-z%]*/i.exec( transform.slice( offset + value.length ) )![ 0 ];
					// A decaying swing has no exact centre, and a face at rest is square to the viewer.
					const quarter = Math.round( centre / 90 ) * 90;
					if ( unit === 'deg' && Math.abs( centre - quarter ) <= squareDeg ) return String( quarter + 0 );
					return String( Number( centre.toFixed( unit === 'deg' || unit === 'px' || unit === '%' ? 0 : 2 ) ) + 0 );
				} );
				const base = new DOMMatrix( pose );
				return {
					transform: pose,
					matrix: Array.from( base.toFloat64Array() ),
					away: Array.from( card.children ).map( face => getComputedStyle( face ).backfaceVisibility === 'hidden' && base.multiply( new DOMMatrix( getComputedStyle( face ).transform ) ).m33 < 0 ? '1' : '0' ).join( '' ),
					html: card.outerHTML,
				};
			}
			await new Promise< void >( resolve => {
				const timer = setTimeout( resolve, 250 );
				requestAnimationFrame( () => { clearTimeout( timer ); frames++; resolve(); } );
			} );
		}
		return null;
	}, { selector, budgetMs, startMs, quietMs: QUIET_MS, quietFrames: QUIET_FRAMES, swingMs: SWING_MS, swing: SWING, squareDeg: SQUARE_DEG } );
}

/** Put the pointer over a part of the card that is not a control of its own. */
async function pointAt( page: Page, trigger: string ): Promise< { x: number; y: number } | null > {
	const point = await page.evaluate( selector => {
		const trigger = document.querySelector( selector );
		if ( ! trigger ) return null;
		trigger.scrollIntoView( { block: 'center', inline: 'center', behavior: 'instant' } );
		const rect = trigger.getBoundingClientRect();
		for ( const down of [ 0.5, 0.35, 0.65, 0.2, 0.8, 0.05, 0.95 ] ) for ( const along of [ 0.5, 0.3, 0.7, 0.1, 0.9 ] ) {
			const x = rect.left + rect.width * along, y = rect.top + rect.height * down;
			const hit = document.elementFromPoint( x, y );
			const control = hit?.closest( 'a[href],button,input,select,textarea,label,summary,video,audio,iframe' );
			if ( hit && trigger.contains( hit ) && ( ! control || control === trigger ) ) return { x, y };
		}
		return null;
	}, trigger );
	if ( point && ! await page.evaluate( () => navigator.maxTouchPoints > 0 ) ) await page.mouse.move( point.x, point.y );
	return point;
}

const samePose = ( a: Pose, b: Pose ) => a.away === b.away && a.matrix.every( ( value, index ) => Math.abs( value - b.matrix[ index ]! ) < 0.05 );

async function proveCard( page: Page, card: Card, deadline: number ): Promise< { evidence: TransformToggleEvidence; html: [ string, string ] } | 'unproven' | 'moving' | 'unrestored' > {
	const rest = ( startMs?: number ) => restingPose( page, card.selector, Math.min( REST_MS, deadline - Date.now() ), startMs );
	const press = async () => {
		const point = await pointAt( page, card.trigger );
		if ( ! point ) return null;
		const turned = rest( START_MS );
		await cancelUnhandledLinks( page, async () => {
			if ( await page.evaluate( () => navigator.maxTouchPoints > 0 ) ) await page.touchscreen.tap( point.x, point.y );
			else await page.mouse.click( point.x, point.y );
		} );
		return turned;
	};
	// Hovering comes first: a card that turns on hover is not a toggle.
	if ( ! await pointAt( page, card.trigger ) ) return 'unproven';
	const resting = await rest();
	if ( ! resting ) return 'moving';
	const turned = await press();
	if ( ! turned ) return 'unrestored';
	if ( turned.away === resting.away ) return samePose( resting, turned ) ? 'unproven' : 'unrestored';
	const returned = await press();
	if ( ! returned || ! samePose( resting, returned ) ) return 'unrestored';
	return { evidence: { depth: card.depth, poses: [ returned.transform, turned.transform ] }, html: [ returned.html, turned.html ] };
}

const REASONS = {
	moving: 'the card did not come to rest',
	unrestored: 'activating the card again did not restore its resting pose',
	limit: 'component exploration limit',
};

/**
 * Capture every card that a press turns over and a second press turns back.
 * One that no press turns is left out, for the later probes to classify.
 */
export async function exploreTransformToggles( page: Page, options: { skip?: string; deadline: number; components?: CapturedComponent[] } ): Promise< CapturedComponent[] > {
	await ensurePageHelpers( page );
	// tsx instruments nested functions with __name(); the built bundle does not.
	await page.evaluate( 'globalThis.__name ??= fn => fn' );
	const captured: CapturedComponent[] = [];
	const cards = await turnedCards( page, options.skip ).catch( orElse< Card[] >( [] ) );
	for ( const card of Array.isArray( cards ) ? cards : [] ) {
		const proof = Date.now() > options.deadline ? 'limit' : await proveCard( page, card, options.deadline ).catch( orElse( 'unrestored' as const ) );
		if ( proof === 'unproven' ) continue;
		const component: CapturedComponent = { selector: card.selector, kind: 'disclosure', initial: 'closed', states: [ { id: 'closed', html: '' } ], transitions: [], status: 'partial' };
		if ( typeof proof === 'string' ) component.reason = REASONS[ proof ];
		else {
			const trigger = { selector: card.trigger, action: 'click' as const };
			Object.assign( component, {
				status: 'captured', transformToggle: proof.evidence,
				states: [ { id: 'closed', html: proof.html[ 0 ] }, { id: 'open', html: proof.html[ 1 ] } ],
				transitions: [ { from: 'closed', to: 'open', trigger }, { from: 'open', to: 'closed', trigger } ],
			} satisfies Partial< CapturedComponent > );
		}
		captured.push( component );
		options.components?.push( component );
	}
	return captured;
}
