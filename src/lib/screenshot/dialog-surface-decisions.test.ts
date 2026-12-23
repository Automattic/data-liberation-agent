import { describe, expect, it } from 'vitest';
import {
	chooseDialogSurface,
	dialogDescriptor,
	dialogPresentation,
	dialogSurfaceRole,
	namesMenuControl,
	slidIntoView,
	type DialogCandidateFact,
	type DialogCaptureFacts,
	type DialogOffscreenFact,
	type DialogSurfaceChoice,
	type DialogSurfaceFacts,
} from './dialog-surface-decisions.js';

const quiet = { spontaneous: false, slideSet: false, restingChrome: false, containsTrigger: false };
const candidate = ( ref: number, overrides: Partial< DialogCandidateFact > = {} ): DialogCandidateFact => ( {
	ref, escapedId: null, visible: true, visibleBefore: false, semantic: false, inCarousel: false, width: 300, height: 300, ...quiet, ...overrides,
} );
const offscreen = ( ref: number, overrides: Partial< DialogOffscreenFact > = {} ): DialogOffscreenFact => ( {
	ref, parent: -1, controlled: false, semantic: false, pos: '-400,0', inTrigger: false, visible: true, viewportArea: 50_000,
	position: 'fixed', transformed: false, left: 0, top: 0, interactive: true, ...quiet, ...overrides,
} );
const facts = ( overrides: Partial< DialogSurfaceFacts > = {} ): DialogSurfaceFacts => ( {
	triggerCollapsed: false, marked: true, controlled: [], candidates: [], revealed: [], offscreen: [], ...overrides,
} );

describe( 'chooseDialogSurface', () => {
	interface Case {
		name: string;
		facts: DialogSurfaceFacts;
		existing?: string[];
		controlledDisclosure?: boolean;
		expected: DialogSurfaceChoice | undefined;
	}
	it.each< Case >( [
		{ name: 'a collapsed trigger opened nothing', facts: facts( { triggerCollapsed: true, candidates: [ candidate( 1 ) ] } ), expected: undefined },
		{
			name: 'climbs a controlled panel to its revealed root',
			facts: facts( { controlled: [ { ref: 1, shown: true, visibleBefore: false, containsTrigger: false, root: 2, semantic: { ref: 3, visible: true } } ] } ),
			expected: { ref: 2, motion: false, surfaceRef: 2, ownedSurfaceRef: 3 },
		},
		{
			name: 'keeps an authored aria-controls disclosure panel, even when visible before',
			facts: facts( { controlled: [ { ref: 1, shown: true, visibleBefore: true, containsTrigger: false, root: 2, semantic: null } ] } ),
			controlledDisclosure: true,
			expected: { ref: 1, motion: false, surfaceRef: 1, ownedSurfaceRef: null },
		},
		{
			name: 'skips a controlled panel visible before for an ordinary trigger',
			facts: facts( { controlled: [ { ref: 1, shown: true, visibleBefore: true, containsTrigger: false, root: 1, semantic: null } ], candidates: [ candidate( 4 ) ] } ),
			expected: { ref: 4, motion: false, surfaceRef: 4, ownedSurfaceRef: null },
		},
		{
			name: 'takes a semantic surface outside a carousel regardless of size',
			facts: facts( { candidates: [ candidate( 1, { semantic: true, width: 10, height: 10 } ) ] } ),
			expected: { ref: 1, motion: false, surfaceRef: 1, ownedSurfaceRef: null },
		},
		{
			name: 'skips a small, an independent and a previously visible candidate',
			facts: facts( { candidates: [ candidate( 1, { width: 100, height: 100 } ), candidate( 2, { spontaneous: true } ), candidate( 3, { visibleBefore: true } ), candidate( 4, { width: 201, height: 200 } ) ] } ),
			expected: { ref: 4, motion: false, surfaceRef: 4, ownedSurfaceRef: null },
		},
		{
			name: 'judges unmarked candidates against the selectors seen before',
			facts: facts( { marked: false, candidates: [ candidate( 1, { escapedId: 'menu' } ), candidate( 2 ), candidate( 3 ) ] } ),
			existing: [ '#menu', 'dialog-candidate:1' ],
			expected: { ref: 3, motion: false, surfaceRef: 3, ownedSurfaceRef: null },
		},
		{
			name: 'falls back to an interactive revealed element that is not independent',
			facts: facts( { revealed: [ { ref: 1, interactive: true, ...quiet, slideSet: true }, { ref: 2, interactive: false, ...quiet }, { ref: 3, interactive: true, ...quiet } ] } ),
			expected: { ref: 3, motion: false, surfaceRef: null, ownedSurfaceRef: null },
		},
		{
			name: 'falls back to the outermost drawer that slid into view',
			facts: facts( { offscreen: [ offscreen( 1 ), offscreen( 2, { parent: 0 } ), offscreen( 3, { parent: 0, pos: '' } ) ] } ),
			expected: { ref: 1, motion: true, surfaceRef: null, ownedSurfaceRef: null },
		},
		{
			name: 'skips a drawer whose parent also slid',
			facts: facts( { offscreen: [ offscreen( 1, { parent: 1 } ), offscreen( 2 ) ] } ),
			expected: { ref: 2, motion: true, surfaceRef: null, ownedSurfaceRef: null },
		},
		{
			name: 'never takes an element holding the trigger on any path, nor content it carried into view',
			facts: facts( {
				controlled: [ { ref: 1, shown: true, visibleBefore: false, containsTrigger: true, root: 1, semantic: null } ],
				candidates: [ candidate( 2, { containsTrigger: true, semantic: true } ) ],
				revealed: [ { ref: 3, interactive: true, ...quiet, containsTrigger: true } ],
				offscreen: [ offscreen( 4, { containsTrigger: true } ), offscreen( 5, { parent: 0, position: 'absolute' } ) ],
			} ),
			expected: undefined,
		},
		{
			name: 'keeps looking past an element holding the trigger for the panel it opened',
			facts: facts( { candidates: [ candidate( 1, { containsTrigger: true } ), candidate( 2, { semantic: true } ) ] } ),
			expected: { ref: 2, motion: false, surfaceRef: 2, ownedSurfaceRef: null },
		},
		{
			name: 'never takes chrome in view at load that scrolled back, unless the trigger owns it or it is a popup',
			facts: facts( {
				candidates: [ candidate( 1, { restingChrome: true } ) ],
				revealed: [ { ref: 2, interactive: true, ...quiet, restingChrome: true } ],
				offscreen: [ offscreen( 3, { restingChrome: true, position: 'sticky', transformed: true } ) ],
			} ),
			expected: undefined,
		},
		{
			name: 'keeps a semantic popup that was in view at load',
			facts: facts( { candidates: [ candidate( 1, { restingChrome: true, semantic: true } ) ] } ),
			expected: { ref: 1, motion: false, surfaceRef: 1, ownedSurfaceRef: null },
		},
		{ name: 'reveal and motion need visible-before marks', facts: facts( { marked: false, revealed: [ { ref: 1, interactive: true, ...quiet } ], offscreen: [ offscreen( 2 ) ] } ), expected: undefined },
	] )( '$name', ( { facts, existing = [], controlledDisclosure = false, expected } ) => {
		expect( chooseDialogSurface( facts, { existing, controlledDisclosure } ) ).toEqual( expected );
	} );
} );

describe( 'slidIntoView', () => {
	interface Case { name: string; fact: DialogOffscreenFact; expected: boolean }
	it.each< Case >( [
		{ name: 'a fixed drawer that moved', fact: offscreen( 1 ), expected: true },
		{ name: 'movement within 48px', fact: offscreen( 1, { pos: '48,-48' } ), expected: false },
		{ name: 'vertical movement', fact: offscreen( 1, { pos: '0,49' } ), expected: true },
		{ name: 'a missing vertical position', fact: offscreen( 1, { pos: '0' } ), expected: false },
		{ name: 'inside a trigger', fact: offscreen( 1, { inTrigger: true } ), expected: false },
		{ name: 'mostly off screen', fact: offscreen( 1, { viewportArea: 9_999 } ), expected: false },
		{ name: 'in-flow displacement', fact: offscreen( 1, { position: 'static' } ), expected: false },
		{ name: 'a transformed in-flow panel', fact: offscreen( 1, { position: 'static', transformed: true } ), expected: true },
		{ name: 'a controlled in-flow panel', fact: offscreen( 1, { position: 'static', controlled: true } ), expected: true },
		{ name: 'an independent reveal', fact: offscreen( 1, { spontaneous: true } ), expected: false },
		{ name: 'an independent semantic popup', fact: offscreen( 1, { spontaneous: true, semantic: true } ), expected: true },
		{ name: 'chrome in view at load', fact: offscreen( 1, { restingChrome: true } ), expected: false },
		{ name: 'controlled chrome in view at load', fact: offscreen( 1, { restingChrome: true, controlled: true } ), expected: true },
		{ name: 'without interactive content', fact: offscreen( 1, { interactive: false } ), expected: false },
	] )( '$name', ( { fact, expected } ) => {
		expect( slidIntoView( fact ) ).toBe( expected );
	} );
} );

const captured = ( overrides: Partial< DialogCaptureFacts > = {} ): DialogCaptureFacts => ( {
	tagName: 'DIV', id: '', escapedId: null, semanticRole: null, role: null, ariaModal: null, ariaLabel: null, navigation: false, links: false,
	trigger: null, modalOpen: false, hidesPage: false, fixed: false, width: 100, height: 100, viewport: { width: 1000, height: 1000 }, html: '<div></div>', ...overrides,
} );

describe( 'dialogSurfaceRole', () => {
	interface Case { name: string; facts: DialogCaptureFacts; expected: string | undefined }
	it.each< Case >( [
		{ name: 'the semantic surface role first', facts: captured( { semanticRole: 'listbox', role: 'menu' } ), expected: 'listbox' },
		{ name: 'then the panel role', facts: captured( { role: 'region' } ), expected: 'region' },
		{ name: 'a dialog element', facts: captured( { tagName: 'DIALOG' } ), expected: 'dialog' },
		{ name: 'an aria-modal panel', facts: captured( { ariaModal: 'true' } ), expected: 'dialog' },
		{ name: 'a navigation panel', facts: captured( { navigation: true } ), expected: 'menu' },
		{ name: 'links from a chrome trigger', facts: captured( { links: true, trigger: { chrome: true, label: 'Open' } } ), expected: 'menu' },
		{ name: 'links from a menu-labelled trigger', facts: captured( { links: true, trigger: { chrome: false, label: '  Main\n menu ' } } ), expected: 'menu' },
		{ name: 'links from another trigger', facts: captured( { links: true, trigger: { chrome: false, label: 'Filters' } } ), expected: undefined },
		{ name: 'no evidence', facts: captured(), expected: undefined },
	] )( '$name', ( { facts, expected } ) => {
		expect( dialogSurfaceRole( facts ) ).toBe( expected );
	} );
} );

describe( 'namesMenuControl', () => {
	interface Case { name: string; trigger: DialogCaptureFacts['trigger']; expected: boolean }
	it.each< Case >( [
		{ name: 'no trigger', trigger: null, expected: false },
		{ name: 'menu within the first 30 characters', trigger: { chrome: false, label: 'Menu' }, expected: true },
		{ name: 'menu past the first 30 characters', trigger: { chrome: false, label: `${ 'x'.repeat( 30 ) } menu` }, expected: false },
		{ name: 'a word containing menu', trigger: { chrome: false, label: 'menus' }, expected: false },
	] )( '$name', ( { trigger, expected } ) => {
		expect( namesMenuControl( trigger ) ).toBe( expected );
	} );
} );

describe( 'dialogPresentation', () => {
	interface Case { name: string; facts: DialogCaptureFacts; expected: 'modal' | 'dropdown' }
	it.each< Case >( [
		{ name: 'aria-modal', facts: captured( { ariaModal: 'true' } ), expected: 'modal' },
		{ name: 'an open modal dialog', facts: captured( { modalOpen: true } ), expected: 'modal' },
		{ name: 'a fixed panel covering 60% of the viewport', facts: captured( { fixed: true, width: 600, height: 1000 } ), expected: 'modal' },
		{ name: 'a smaller fixed panel', facts: captured( { fixed: true, width: 599, height: 1000 } ), expected: 'dropdown' },
		{ name: 'a side drawer that hides the page', facts: captured( { role: 'dialog', hidesPage: true, fixed: true, width: 300, height: 1000 } ), expected: 'modal' },
		{ name: 'a menu that hides the page', facts: captured( { role: 'menu', hidesPage: true, fixed: true } ), expected: 'dropdown' },
		{ name: 'an in-flow dialog that hides the page', facts: captured( { role: 'dialog', hidesPage: true } ), expected: 'dropdown' },
		{ name: 'a large in-flow panel', facts: captured( { width: 1000, height: 1000 } ), expected: 'dropdown' },
	] )( '$name', ( { facts, expected } ) => {
		expect( dialogPresentation( facts ) ).toBe( expected );
	} );
} );

describe( 'dialogDescriptor', () => {
	it.each< { name: string; facts: DialogCaptureFacts; expected: object } >( [
		{
			name: 'an id-less panel is named by the capture marker',
			facts: captured( { navigation: true } ),
			expected: { selector: '[data-lib-interaction-dialog="captured"]', tag: 'div', role: 'menu', ariaModal: false, presentation: 'dropdown', html: '<div></div>' },
		},
		{
			name: 'an identified modal keeps its id and label',
			facts: captured( { tagName: 'DIALOG', id: 'a:b', escapedId: 'a\\:b', ariaModal: 'true', ariaLabel: 'Sign in' } ),
			expected: { selector: '#a\\:b', tag: 'dialog', id: 'a:b', role: 'dialog', ariaModal: true, ariaLabel: 'Sign in', presentation: 'modal', html: '<div></div>' },
		},
	] )( '$name', ( { facts, expected } ) => {
		expect( dialogDescriptor( facts ) ).toStrictEqual( expected );
	} );
} );
