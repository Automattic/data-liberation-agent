import { expect, it } from 'vitest';
import { interactionReportMismatch, projectInteractionReport } from './interaction-projection.js';
import type { InteractionStatesReport } from './screenshot/interaction-capture.js';

/**
 * A Wix blog post's share menu sits in the post body with a per-post trigger
 * id, and the FAQ widget mints fresh panel ids on every load. Derivation keeps
 * the representative's skeleton node and the member's id; the projected
 * report must name the member's control and match the member's own capture.
 */
const doc = ( id: string ) => `<main><button data-blocks-engine-node-id="n759" id="${ id }" aria-haspopup="menu" aria-label="More actions"></button></main>`;
const report = ( postId: string, faqId: string, labels = [ 'More actions' ] ): InteractionStatesReport => ( {
	schema: 'blocks-engine-capture/interaction-states/v2',
	sourceUrl: `https://example.com/post/${ postId }`,
	viewport: { width: 1440, height: 900 },
	capturedAt: new Date().toISOString(),
	states: labels.map( label => ( {
		status: 'captured' as const,
		trigger: { selector: `#${ postId }`, tag: 'button', id: postId, ariaHaspopup: 'menu', label, dataBindings: {} },
		dialog: { selector: '[data-lib-interaction-dialog="captured"]', tag: 'div', ariaModal: false, html: `<div role="menu" aria-labelledby="${ postId }"><button aria-controls="${ faqId }">Share Post</button><div id="${ faqId }"></div></div>`, htmlBytes: 128, htmlTruncated: false },
	} ) ),
} );

it.each( [
	{ name: 'per-post ids project and runtime ids compare by reference', captured: report( 'more-button-member', 'faq-i0vrs54202' ), mismatch: undefined },
	{ name: 'panel byte counts that include capture numbering do not count', captured: { ...report( 'more-button-member', 'faq-i0vrs54202' ), states: report( 'more-button-member', 'faq-i0vrs54202' ).states.map( state => ( { ...state, dialog: { ...state.dialog!, htmlBytes: 157 } } ) ) }, mismatch: undefined },
	{ name: 'a menu only the member captured fails', captured: report( 'more-button-member', 'faq-i0vrs54202', [ 'More actions', 'More' ] ), mismatch: 'states: 1 projected, 2 captured (captured-only "More")' },
] )( '$name', ( { captured, mismatch } ) => {
	const projected = projectInteractionReport( doc( 'more-button-rep' ), doc( 'more-button-member' ), report( 'more-button-rep', 'faq-clu20111699' ) );
	expect( projected?.states[ 0 ]?.trigger ).toMatchObject( { id: 'more-button-member', selector: '#more-button-member' } );
	expect( projected?.states[ 0 ]?.dialog?.html ).toContain( 'aria-labelledby="more-button-member"' );
	expect( interactionReportMismatch( projected, captured ) ).toBe( mismatch );
} );

/**
 * A share menu that rests in the page names its post's address and number, and
 * its script places it on the page. The member's own capture opens the same
 * menu with the member's values, at the same offset from the button.
 */
it( 'gives a member the share menu its own page holds, unless opening it changes something else', () => {
	const menu = ( post: number, top?: number, label = 'Mail' ) => `<ul id="share-${ post }" ${ top === undefined ? 'class="menu" data-blocks-engine-node-id="n2" hidden=""' : `class="menu open" style="left: 24px; top: ${ top }px; display: block;"` } data-url="https://example.com/post/${ post }"><li data-href="https://share.test/${ post }?to=mail">${ label }</li></ul>`;
	const page = ( post: number ) => `<html><body><button id="button-${ post }" data-blocks-engine-node-id="n1" aria-haspopup="menu" aria-controls="share-${ post }">Share</button>${ menu( post ) }</body></html>`;
	const capture = ( post: number, top: number, { label, x = 0 }: { label?: string; x?: number } = {} ): InteractionStatesReport => {
		const base = report( `button-${ post }`, 'faq' );
		const html = menu( post, top, label );
		return {
			...base,
			states: base.states.map( state => ( { ...state, dialog: { ...state.dialog!, selector: `#share-${ post }`, id: `share-${ post }`, html, anchor: { x, y: 0 } } } ) ),
			components: [ { selector: `#button-${ post }`, kind: 'menu', initial: 'closed', states: [ { id: 'closed', html: '' }, { id: 'open', html } ], transitions: [], status: 'captured' } ],
		};
	};
	const projected = projectInteractionReport( page( 101 ), page( 102 ), capture( 101, 275 ) );
	expect( projected?.states[ 0 ]?.dialog?.html ).toBe( menu( 102, 275 ) );
	expect( interactionReportMismatch( projected, capture( 102, 1070.5 ) ) ).toBeUndefined();
	expect( interactionReportMismatch( projected, capture( 102, 275, { label: 'Letter' } ) ) ).toMatch( /^states:/ );
	expect( interactionReportMismatch( projected, capture( 102, 275, { x: -176 } ) ) ).toMatch( /^states:/ );
} );

/**
 * Each post body carries its own FAQ accordion: different questions, a
 * different number of items. Every member item replays the representative's
 * observed toggle on the member's own question, addressed where it sits.
 */
it( 'replays a content accordion on every member item', () => {
	const item = ( question: string, id: string ) => `<div class="faq"><div role="button" aria-expanded="false" aria-controls="${ id }">${ question }</div><div id="${ id }" class="body collapsed">Answer</div></div>`;
	const page = ( items: string ) => `<html><body><main data-blocks-engine-node-id="n1"><article>${ items }</article></main></body></html>`;
	const repPage = page( item( 'Rep question?', 'clu1' ) );
	const memberPage = page( item( 'First member question?', 'i0v1' ) + item( 'Second member question?', 'i0v2' ) );
	const selector = 'body > main:nth-of-type(1) > article:nth-of-type(1) > div:nth-of-type(1) > div:nth-of-type(1)';
	const open = '<div role="button" aria-expanded="true" aria-controls="clu1">Rep question?</div><div id="clu1" class="body">Answer</div>';
	const projected = projectInteractionReport( repPage, memberPage, {
		...report( 'rep', 'clu1' ),
		states: [],
		components: [ { selector, kind: 'disclosure', initial: 'closed', states: [ { id: 'open', html: open } ], transitions: [ { from: 'closed', to: 'open', trigger: { selector, action: 'click' } } ], status: 'captured' } ],
	} );
	expect( projected?.components?.map( component => [ component.selector, component.transitions[ 0 ]!.trigger.selector, component.states[ 0 ]!.html ] ) ).toEqual( [
		[ selector, selector, '<div role="button" aria-expanded="true" aria-controls="i0v1">First member question?</div><div id="i0v1" class="body">Answer</div>' ],
		[ selector.replace( 'div:nth-of-type(1) > div', 'div:nth-of-type(2) > div' ), selector.replace( 'div:nth-of-type(1) > div', 'div:nth-of-type(2) > div' ), '<div role="button" aria-expanded="true" aria-controls="i0v2">Second member question?</div><div id="i0v2" class="body">Answer</div>' ],
	] );
} );

/**
 * An observed open trigger can carry another label or icon. A member with the
 * same control shows that content; one with its own wording was never observed
 * open, so it keeps its wording and takes only the attribute changes.
 */
it.each( [
	{ name: 'the same label', label: 'See all', open: 'See <b>less</b>' },
	{ name: 'its own label', label: 'See all plants', open: 'See all plants' },
] )( 'replays a relabelled trigger on a member with $name', ( { label, open } ) => {
	const page = ( text: string, answer: string ) => `<html><body><button id="more" data-blocks-engine-node-id="n1" aria-expanded="false" aria-controls="list">${ text }</button><div id="list" data-blocks-engine-node-id="n2">${ answer }</div></body></html>`;
	const projected = projectInteractionReport( page( 'See all', 'Source' ), page( label, 'Member' ), {
		...report( 'rep', 'faq', [] ),
		components: [ { selector: '#more', kind: 'disclosure', initial: 'closed', states: [
			{ id: 'closed', html: '<button id="more" aria-expanded="false" aria-controls="list">See all</button><div id="list">Source</div>' },
			{ id: 'open', html: '<button id="more" aria-expanded="true" aria-controls="list">See <b>less</b></button><div id="list" class="all">Source</div>' },
		], transitions: [], status: 'captured' } ],
	} );
	const html = ( expanded: boolean, text: string, attributes = '' ) => `<button id="more" data-blocks-engine-node-id="n1" aria-expanded="${ expanded }" aria-controls="list">${ text }</button><div id="list" data-blocks-engine-node-id="n2"${ attributes }>Member</div>`;
	expect( projected?.components?.[ 0 ]?.states.map( state => state.html ) ).toEqual( [ html( false, label ), html( true, open, ' class="all"' ) ] );
} );

it( 'keeps each derived page’s own content when tabs swap sibling panes', () => {
	const page = ( label: string ) => `<div role="tablist" id="tabs" data-blocks-engine-node-id="t"></div><div id="a">${ label } A</div><div id="b" hidden>${ label } B</div>`;
	const projected = projectInteractionReport( page( 'Source' ), page( 'Member' ), {
		...report( 'post', 'faq', [] ),
		components: [ {
			selector: '#tabs', kind: 'tabs', status: 'captured', initial: 'tab-0', panel: '#a', existingPanels: true, transitions: [],
			states: [
				{ id: 'tab-0', html: '<div id="a" role="tabpanel">Source A</div>' },
				{ id: 'tab-1', html: '<div id="b" role="tabpanel">Source B</div>' },
			],
		} ],
	} );
	expect( projected?.components?.[ 0 ]?.states.map( state => state.html ) ).toEqual( [
		'<div id="a" role="tabpanel">Member A</div>',
		'<div id="b" role="tabpanel">Member B</div>',
	] );
} );

it( 'keeps dialog projection when upload and trigger ids change between loads', () => {
	const capture = ( id: string ) => ( {
		...report( 'share', 'faq' ),
		uploads: [ { trigger: 'form > span', triggerId: `button-${ id }`, selector: 'form > input', label: 'Add document', id, name: 'attachment', multiple: false, accept: '' } ],
	} );
	expect( interactionReportMismatch( capture( 'upload-1' ), capture( 'upload-2' ) ) ).toBeUndefined();
} );
