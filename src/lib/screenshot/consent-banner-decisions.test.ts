import { describe, expect, it } from 'vitest';
import type { ConsentElementFacts, ConsentGeometryFacts } from './consent-banner-facts.js';
import {
	chooseConsentControls,
	chooseConsentProse,
	consentBannerFromFacts,
	consentContent,
	consentGeometryRequest,
	consentSurface,
	paintsConsentBox,
} from './consent-banner-decisions.js';
import { mergeConsentLayouts } from '../consent-banner-layout.js';

const TRANSPARENT = { backgroundColor: 'rgba(0, 0, 0, 0)', borderStyle: 'none', borderWidth: '0px', boxShadow: 'none' };

const element = ( overrides: Partial< ConsentElementFacts > = {} ): ConsentElementFacts => ( {
	parent: 0, visible: true, visuallyHidden: false, ownText: 0, display: 'block', paint: TRANSPARENT,
	href: null, control: false, clickable: false, heading: false, inControl: false, proseExcluded: false, nonProse: false,
	button: false, anchor: false, media: false, innerText: '', ariaLabel: '', value: '', ...overrides,
} );
const root = () => element( { parent: -1 } );
const button = ( innerText: string, parent = 0 ) => element( { parent, control: true, button: true, inControl: true, proseExcluded: true, display: 'inline-block', innerText } );
const link = ( innerText: string, href: string, parent = 0 ) => element( { parent, control: true, anchor: true, inControl: true, proseExcluded: true, display: 'inline', innerText, href } );
const prose = ( ownText: number, parent = 0, overrides: Partial< ConsentElementFacts > = {} ) => element( { parent, ownText, ...overrides } );

const PAGE = 'https://example.test/page#top';

describe( 'chooseConsentControls', () => {
	interface Case {
		name: string;
		elements: ConsentElementFacts[];
		expected: ReturnType< typeof chooseConsentControls >;
	}
	it.each< Case >( [
		{
			name: 'accept all outranks a softer allow; reject and policy are classified',
			elements: [ root(), button( 'Allow selection' ), button( 'Accept all' ), button( 'Reject' ), link( 'Privacy policy', 'https://example.test/privacy' ) ],
			expected: { links: [ 4 ], controls: [ 1, 2, 3 ], reject: 3, policy: 4, accept: 2 },
		},
		{
			name: 'a same-document fragment link is a control, not a link',
			elements: [ root(), link( 'OK', 'https://example.test/page#consent' ) ],
			expected: { links: [], controls: [ 1 ], accept: 1 },
		},
		{
			name: 'an unlabelled control falls back to the first non-dismissal control',
			elements: [ root(), button( 'Settings' ), button( 'Weiter' ) ],
			expected: { links: [], controls: [ 1, 2 ], settings: [ 1 ], accept: 2 },
		},
		{
			name: 'a close and a settings control are neither accept nor reject',
			elements: [ root(), button( 'Preferences' ), button( 'Accept' ), { ...button( '' ), ariaLabel: 'Close' } ],
			expected: { links: [], controls: [ 1, 2, 3 ], close: 3, settings: [ 1 ], accept: 2 },
		},
		{
			name: 'without controls, a non-policy link accepts',
			elements: [ root(), link( 'Cookie policy', 'https://example.test/cookies' ), link( 'Continue', 'https://example.test/next' ) ],
			expected: { links: [ 1, 2 ], controls: [], policy: 1, accept: 2 },
		},
		{
			name: 'an icon-only link is branding, not the policy',
			elements: [ root(), link( '', 'https://vendor.test/' ), button( 'Got it ok' ) ],
			expected: { links: [ 1 ], controls: [ 2 ], accept: 2 },
		},
		{
			name: 'an accept without a label reads nothing',
			elements: [ root(), element( { control: true, button: true } ) ],
			expected: undefined,
		},
		{
			name: 'invisible controls are ignored',
			elements: [ root(), { ...button( 'Accept' ), visible: false } ],
			expected: undefined,
		},
	] )( '$name', ( { elements, expected } ) => {
		expect( chooseConsentControls( elements, PAGE ) ).toEqual( expected );
	} );
} );

describe( 'chooseConsentProse', () => {
	interface Case {
		name: string;
		elements: ConsentElementFacts[];
		expected: Partial< ReturnType< typeof chooseConsentProse > >;
	}
	it.each< Case >( [
		{
			name: 'the longest own text is the prose and a leading heading is the title',
			elements: [ root(), element( { heading: true, innerText: '  Your   privacy ', ownText: 12 } ), prose( 80 ), prose( 10 ), button( 'Accept' ) ],
			expected: { heading: 1, prose: 2, proseCandidates: [ 2, 3 ], title: 'Your privacy', remove: [ 1, 4 ], pad: [ 1, 2, 3 ] },
		},
		{
			name: 'a heading after the prose is not a title and is kept as prose',
			elements: [ root(), prose( 80 ), element( { heading: true, innerText: 'Later', ownText: 5 } ), button( 'Accept' ) ],
			expected: { heading: 2, prose: 1, proseCandidates: [ 1 ], remove: [ 3 ] },
		},
		{
			name: 'an inline control inside the prose keeps its label; a block one is dropped',
			elements: [ root(), prose( 80 ), button( 'Preferences', 1 ), { ...button( 'Manage', 1 ), display: 'block' }, button( 'Accept' ) ],
			expected: { prose: 1, remove: [ 3, 4 ] },
		},
		{
			name: 'screen-reader-only and non-prose elements are dropped',
			elements: [ root(), prose( 80 ), prose( 30, 0, { visuallyHidden: true } ), element( { nonProse: true } ), button( 'Accept' ) ],
			expected: { prose: 1, proseCandidates: [ 1 ], remove: [ 2, 3, 4 ] },
		},
	] )( '$name', ( { elements, expected } ) => {
		const controls = chooseConsentControls( elements, PAGE )!;
		expect( chooseConsentProse( elements, controls ) ).toMatchObject( expected );
	} );
} );

describe( 'paintsConsentBox', () => {
	interface Case { name: string; paint: ConsentElementFacts['paint']; paints: boolean }
	it.each< Case >( [
		{ name: 'transparent', paint: TRANSPARENT, paints: false },
		{ name: 'an opaque rgb background', paint: { ...TRANSPARENT, backgroundColor: 'rgb(255, 255, 255)' }, paints: true },
		{ name: 'a translucent background', paint: { ...TRANSPARENT, backgroundColor: 'rgba(0, 0, 0, 0.5)' }, paints: true },
		{ name: 'a drawn border', paint: { ...TRANSPARENT, borderStyle: 'solid', borderWidth: '0px 1px' }, paints: true },
		{ name: 'a zero-width border', paint: { ...TRANSPARENT, borderStyle: 'solid', borderWidth: '0px' }, paints: false },
		{ name: 'a shadow', paint: { ...TRANSPARENT, boxShadow: 'rgb(0, 0, 0) 0px 1px 2px 0px' }, paints: true },
	] )( '$name', ( { paint, paints } ) => {
		expect( paintsConsentBox( paint ) ).toBe( paints );
	} );
} );

describe( 'consentSurface and consentContent', () => {
	interface Case { name: string; elements: ConsentElementFacts[]; prose: number | undefined; accept: number; surface: number; content: number }
	const painted = { ...TRANSPARENT, backgroundColor: 'rgb(255, 255, 255)' };
	it.each< Case >( [
		{
			name: 'a painted panel inside a transparent wrapper is the surface',
			// root > wrapper(1) > panel(2) > [ text(3), actions(4) > accept(5) ]
			elements: [ root(), element(), element( { parent: 1, paint: painted } ), prose( 50, 2 ), element( { parent: 2 } ), button( 'Accept', 4 ) ],
			prose: 3, accept: 5, surface: 2, content: 2,
		},
		{
			name: 'nothing painted keeps the root',
			elements: [ root(), element(), prose( 50, 1 ), button( 'Accept', 1 ) ],
			prose: 2, accept: 3, surface: 0, content: 1,
		},
		{
			name: 'without prose the root is the surface and the accept parent the content',
			elements: [ root(), element( { paint: painted } ), button( 'Accept', 1 ) ],
			prose: undefined, accept: 2, surface: 0, content: 1,
		},
		{
			name: 'a painted root wins over painted descendants',
			elements: [ { ...root(), paint: painted }, element( { paint: painted } ), prose( 50, 1 ), button( 'Accept', 1 ) ],
			prose: 2, accept: 3, surface: 0, content: 1,
		},
	] )( '$name', ( { elements, prose, accept, surface, content } ) => {
		expect( consentSurface( elements, prose, accept ) ).toBe( surface );
		expect( consentContent( elements, prose, accept ) ).toBe( content );
	} );
} );

describe( 'consentBannerFromFacts', () => {
	const box = ( left: number, top: number, width: number, height: number ) => ( { left, top, width, height, right: left + width, bottom: top + height } );
	const geometry = ( overrides: Partial< ConsentGeometryFacts > = {} ): ConsentGeometryFacts => ( {
		viewport: 1440, innerHeight: 900,
		surface: { box: box( 0, 800, 1440, 100 ), style: {
			padding: '16.4px 24px', boxShadow: 'none', backgroundColor: 'rgb(255, 255, 255)', position: 'fixed', top: 'auto', bottom: '0px', borderRadius: '0px',
		} },
		button: { box: box( 1300, 830, 100, 40 ), style: {
			borderRadius: '4px', padding: '8px 16px', borderStyle: 'none', borderWidth: '0px', borderColor: 'rgb(0, 0, 0)', fontSize: '14px', fontFamily: 'Inter',
			lineHeight: 'normal', fontWeight: '600', letterSpacing: 'normal', minHeight: '39.6px', margin: '0px', backgroundColor: 'rgb(0, 0, 255)', color: 'rgb(255, 255, 255)',
		}, textHeight: 17 },
		typography: { fontFamily: 'Inter', fontSize: '14px', lineHeight: '20px', margin: '0px', color: 'rgb(0, 0, 0)' },
		content: { box: box( 0, 800, 1440, 100 ), style: {
			rowGap: 'normal', columnGap: '12px', alignItems: 'center', flexDirection: 'row', borderLeftWidth: '0px', paddingLeft: '24px', borderRightWidth: '0px', paddingRight: '40px',
		} },
		prose: box( 24, 830, 1000, 40 ), title: null, link: null, leaves: [], actions: [ box( 1300, 830, 100, 40 ) ], close: null, containers: [], ...overrides,
	} );
	interface Case {
		name: string;
		geometry: ConsentGeometryFacts;
		expected: Record< string, unknown >;
		layout: Record< string, unknown >;
	}
	it.each< Case >( [
		{
			name: 'a full-width bottom strip with an end-aligned control in a row',
			geometry: geometry(),
			expected: { position: 'bottom', presentation: expect.objectContaining( {
				span: 'full', gap: '0px 12px', edge_offset: '0px', padding: '16px 24px',
				button: { border_radius: '4px', padding: '8px 16px', font_size: '14px', font_family: 'Inter', font_weight: '600', min_height: '40px' },
			} ) },
			layout: { min_width: 1440, max_width: 1440, direction: 'row', align_items: 'center', button_align: 'end', span: 'full' },
		},
		{
			name: 'a centered inset card stacks its control under the prose',
			geometry: geometry( {
				surface: { box: box( 520, 300, 400, 300 ), style: { padding: '24px', boxShadow: 'rgb(0, 0, 0) 0px 2px 8px 0px', backgroundColor: 'rgb(255, 255, 255)', position: 'fixed', top: '300px', bottom: 'auto', borderRadius: '8.5px' } },
				button: { ...geometry().button, box: box( 544, 520, 352, 40 ) },
				content: { box: box( 520, 300, 400, 300 ), style: { rowGap: '12px', columnGap: '12px', alignItems: 'normal', flexDirection: 'column', borderLeftWidth: '0px', paddingLeft: '24px', borderRightWidth: '0px', paddingRight: '24px' } },
				prose: box( 544, 330, 352, 100 ),
			} ),
			expected: { position: 'center', presentation: expect.objectContaining( { span: 'inset', gap: '12px', box_shadow: 'rgb(0, 0, 0) 0px 2px 8px 0px' } ) },
			layout: { direction: 'column', button_align: 'stretch', border_radius: '9px', span: 'inset', inline: 'center', width: 400, inline_offset: 520 },
		},
	] )( '$name', ( { geometry, expected, layout } ) => {
		const elements = [ root(), prose( 50 ), button( 'Accept all' ) ];
		const controls = chooseConsentControls( elements, PAGE )!;
		const chosen = chooseConsentProse( elements, controls );
		const banner = consentBannerFromFacts( { elements, controls, prose: chosen, text: 'We use cookies.', geometry, viewportWidth: 1440, selector: 'div#cookie' } );
		expect( banner ).toMatchObject( { schema: 'static-site-importer/consent-banner/v1', text: 'We use cookies.', accept_label: 'Accept all', source_selector: 'div#cookie', ...expected } );
		expect( banner.presentation!.layout![ 0 ] ).toMatchObject( layout );
		expect( consentGeometryRequest( elements, controls, chosen ) ).toMatchObject( { surface: 0, accept: 2, typography: 1, content: 0, prose: 1, title: null, policy: null } );
	} );
	// Observations at several viewports, merged the way capture merges them.
	const mergedLayouts = ( panels: Array< { viewport: number; left: number; width: number } > ) => {
		const elements = [ root(), prose( 50 ), button( 'Accept all' ) ];
		const controls = chooseConsentControls( elements, PAGE )!;
		const chosen = chooseConsentProse( elements, controls );
		return mergeConsentLayouts( panels.flatMap( ( { viewport, left, width } ) => consentBannerFromFacts( {
			elements, controls, prose: chosen, text: 'We use cookies.', viewportWidth: viewport, selector: 'div#cookie',
			geometry: geometry( {
				viewport,
				surface: { ...geometry().surface, box: box( left, 800, width, 80 ) },
				content: { ...geometry().content, box: box( left, 800, width, 80 ) },
				button: { ...geometry().button, box: box( left + width - 140, 820, 100, 40 ) },
				prose: box( left + 24, 820, width - 200, 40 ),
			} ),
		} ).presentation!.layout! ) );
	};
	it( 'keeps the side gap of a centred inset panel whose width follows the viewport', () => {
		// `position:fixed; left:20px; right:20px`.
		const layouts = mergedLayouts( [ 768, 1024, 1440 ].map( viewport => ( { viewport, left: 20, width: viewport - 40 } ) ) );
		expect( layouts ).toHaveLength( 1 );
		expect( layouts[ 0 ] ).toMatchObject( { span: 'inset', inline: 'center', inline_offset: 20 } );
		expect( layouts[ 0 ] ).not.toHaveProperty( 'width' );
	} );
	it( 'keeps the width of a fixed-width centred panel but not its growing side gap', () => {
		const layouts = mergedLayouts( [ 768, 1024, 1440 ].map( viewport => ( { viewport, left: ( viewport - 400 ) / 2, width: 400 } ) ) );
		expect( layouts ).toHaveLength( 1 );
		expect( layouts[ 0 ] ).toMatchObject( { span: 'inset', inline: 'center', width: 400 } );
		expect( layouts[ 0 ] ).not.toHaveProperty( 'inline_offset' );
	} );
} );
