import { describe, expect, it } from 'vitest';
import {
	completeMeasurement,
	decidePageFacts,
	fallbackFacesSettled,
	identifiedImages,
	imageHashRequests,
	imageHashSources,
	imageIdentity,
	linkTargets,
	localOnlyFamilies,
	measuredImages,
	observedImages,
	paintedBackgrounds,
	paintedVectors,
	paintedRegion,
	perceptualHash,
	responsiveAnimations,
	typographyStyles,
	unresolvedFragments,
	visibleTextChars,
	widestImage,
	type AnimationFact,
	type DocumentFacts,
	type ImageFact,
	type PageFacts,
	type TypographyFact,
} from './measure-decisions.js';

const image = ( overrides: Partial< ImageFact > = {} ): ImageFact => ( {
	src: 'https://example.com/a.jpg', role: 'img:', decoded: true, srcsets: [], hidden: false,
	x: 10.4, y: 20.6, width: 200.2, height: 100.5, ...overrides,
} );

describe( 'measuredImages', () => {
	it.each( [
		[ 'visible and large', image(), 1 ],
		[ 'hidden', image( { hidden: true } ), 0 ],
		[ 'at the 50px width floor', image( { width: 50 } ), 0 ],
		[ 'at the 50px height floor', image( { height: 50 } ), 0 ],
		[ 'just above the floor', image( { width: 50.1, height: 50.1 } ), 1 ],
	] )( '%s', ( _label, fact, kept ) => {
		expect( measuredImages( [ fact ], 900 ) ).toHaveLength( kept );
	} );

	it( 'rounds geometry and decides viewport intersection from the unrounded box', () => {
		expect( measuredImages( [ image() ], 900 )[ 0 ] ).toEqual( {
			key: 'https://example.com/a.jpg', role: 'img:', decoded: true, inViewport: true, srcsets: [], x: 10, y: 21, width: 200, height: 101,
		} );
		expect( measuredImages( [ image( { y: 900 } ) ], 900 )[ 0 ].inViewport ).toBe( false );
		expect( measuredImages( [ image( { y: -100.5 } ) ], 900 )[ 0 ].inViewport ).toBe( false );
		expect( measuredImages( [ image( { y: -100.4 } ) ], 900 )[ 0 ].inViewport ).toBe( true );
	} );
} );

describe( 'image identity', () => {
	const grays = Array.from( { length: 64 }, ( _, index ) => index < 32 ? 0 : 255 );

	it( 'thresholds 64 grays at their mean into 16 nibbles', () => {
		expect( perceptualHash( grays ) ).toBe( '00000000ffffffff' );
		expect( perceptualHash( Array( 64 ).fill( 7 ) ) ).toBe( 'ffffffffffffffff' );
	} );

	it.each( [
		[ 'fetch failed', null, { contentHash: null, assetHash: null } ],
		[ 'not fetched', undefined, { contentHash: null, assetHash: null } ],
		[ 'decoded', { assetHash: 'abc', grays }, { contentHash: '00000000ffffffff', assetHash: 'abc' } ],
		[ 'decoded without a digest', { assetHash: null, grays }, { contentHash: '00000000ffffffff', assetHash: null } ],
		[ 'undecodable bytes', { assetHash: 'abc', grays: null }, { contentHash: null, assetHash: 'abc' } ],
		[ 'neither', { assetHash: null, grays: null }, { contentHash: null, assetHash: null } ],
	] as const )( '%s', ( _label, fact, expected ) => {
		expect( imageIdentity( fact as Parameters< typeof imageIdentity >[ 0 ] ) ).toEqual( expected );
	} );

	it( 'fetches each hashable source once and attaches hashes by source', () => {
		const images = measuredImages( [ image(), image( { src: '' } ), image( { src: 'data:image/png;base64,AA' } ), image() ], 900 );
		const sources = imageHashSources( images );
		expect( sources ).toEqual( [ 'https://example.com/a.jpg' ] );
		const identified = identifiedImages( images, sources, [ { assetHash: 'abc', grays: null } ] );
		expect( identified.map( entry => entry.assetHash ) ).toEqual( [ 'abc', null, null, 'abc' ] );
		expect( Object.keys( identified[ 0 ] ) ).toEqual( [ 'key', 'role', 'decoded', 'inViewport', 'srcsets', 'x', 'y', 'width', 'height', 'contentHash', 'assetHash' ] );
	} );

	it( 'hashes an inline image export writes as a file, not an inline placeholder', () => {
		const payload = `data:image/png;base64,${ Buffer.alloc( 4096 ).toString( 'base64' ) }`;
		const images = measuredImages( [ image( { src: payload } ), image( { src: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' } ), image( { src: 'data:image/png;base64,AA' } ) ], 900 );
		expect( imageHashSources( images ) ).toEqual( [ payload ] );
	} );

	it.each( [
		[ 'cover, centred', { objectFit: 'cover', objectPosition: '50% 50%' }, {}, { x: 0, y: 0.25, width: 1, height: 0.5 } ],
		[ 'cover, at the top', { objectFit: 'cover', objectPosition: '50% 0%' }, {}, { x: 0, y: 0, width: 1, height: 0.5 } ],
		[ 'cover, offset in pixels', { objectFit: 'cover', objectPosition: '0px -20px' }, {}, { x: 0, y: 0.1, width: 1, height: 0.5 } ],
		[ 'fill', { objectFit: 'fill', objectPosition: '50% 50%' }, {}, { x: 0, y: 0, width: 1, height: 1 } ],
		[ 'contain', { objectFit: 'contain', objectPosition: '50% 50%' }, {}, { x: 0, y: 0, width: 1, height: 1 } ],
		[ 'filled, half clipped by a frame', { objectFit: 'fill', objectPosition: '50% 50%' }, { width: 100 }, { x: 0, y: 0, width: 0.5, height: 1 } ],
		[ 'not decoded', { objectFit: 'cover', objectPosition: '50% 50%', width: 0 }, {}, null ],
		[ 'clipped away', { objectFit: 'fill', objectPosition: '50% 50%' }, { width: 0 }, null ],
	] )( 'finds the painted part of a file: %s', ( _label, picture, visible, expected ) => {
		const content = { x: 10, y: 20, width: 200, height: 100 };
		expect( paintedRegion( { ...content, ...visible }, { width: 400, height: 400, content, ...picture } ) ).toEqual( expected );
	} );

	it( 'fetches a file once, with every part of it that is painted', () => {
		const content = { x: 0, y: 0, width: 200, height: 100 };
		const picture = { width: 400, height: 400, content, objectFit: 'cover', objectPosition: '50% 50%' };
		const images = measuredImages( [ image( { ...content, picture } ), image( { ...content, picture } ), image( { ...content, picture: { ...picture, objectFit: 'fill' } } ) ], 900 );
		const [ request, ...rest ] = imageHashRequests( images );
		expect( rest ).toEqual( [] );
		expect( request.regions ).toHaveLength( 2 );
		const inverse = grays.map( value => 255 - value );
		const hashed = identifiedImages( images, [ request.src ], [ { assetHash: 'abc', grays, regionGrays: [ grays, inverse ] } ] );
		expect( hashed.map( entry => entry.paintedHash ) ).toEqual( [ '00000000ffffffff', '00000000ffffffff', 'ffffffff00000000' ] );
		expect( observedImages( hashed )[ 0 ] ).not.toHaveProperty( 'region' );
		// A flat part matches any other flat part, so it names no picture.
		expect( identifiedImages( images, [ request.src ], [ { assetHash: 'abc', grays, regionGrays: [ Array( 64 ).fill( 9 ), inverse ] } ] )[ 0 ] ).not.toHaveProperty( 'paintedHash' );
	} );

	it( 'normalizes the loaded key and keeps distinct declared renditions', () => {
		const [ identified ] = identifiedImages( measuredImages( [ image( {
			src: 'https://example.com/a.jpg',
			srcsets: [ 'https://example.com/a.jpg 1x, https://example.com/a-2x.jpg 2x', '', 'data:image/png;base64,AA 1x' ],
		} ) ], 900 ), [], [] );
		const [ observed ] = observedImages( [ identified ] );
		expect( observed ).not.toHaveProperty( 'srcsets' );
		expect( observed.renditions ).toEqual( [ 'a-2x' ] );
	} );
} );

describe( 'backgrounds', () => {
	const background = ( backgroundImage: string, overrides = {} ) => ( { x: 0, y: 0, width: 300.6, height: 60, backgroundImage, hidden: false, ...overrides } );

	it.each( [
		[ 'url() layer', background( 'url("https://example.com/b.jpg")' ), 1 ],
		[ 'gradient only', background( 'linear-gradient(red, blue)' ), 0 ],
		[ 'empty url()', background( 'url("")' ), 0 ],
		[ 'hidden', background( 'url(b.jpg)', { hidden: true } ), 0 ],
		[ 'too short', background( 'url(b.jpg)', { height: 50 } ), 0 ],
	] )( '%s', ( _label, fact, kept ) => {
		expect( paintedBackgrounds( [ fact ] ) ).toHaveLength( kept );
	} );

	it.each( [
		[ 'no images or backgrounds', [], [], null ],
		[ 'images only', [ { width: 120 } ], [], 120 ],
		[ 'wider background', [ { width: 120 } ], [ { width: 301 } ], 301 ],
		[ 'backgrounds only', [], [ { width: 80 } ], 80 ],
	] )( 'widest image: %s', ( _label, images, backgrounds, expected ) => {
		expect( widestImage( images, backgrounds ) ).toBe( expected );
	} );

	// An importer can save an inline SVG as an image file: the source's SVG
	// and the copy's <img> must measure as the same widest image.
	it( 'counts a visible inline SVG above the floor as the widest image', () => {
		const vectors = paintedVectors( [
			{ x: 10.4, y: 0, width: 423.2, height: 174, hidden: false },
			{ x: 0, y: 0, width: 600, height: 300, hidden: true },
			{ x: 0, y: 0, width: 36, height: 40, hidden: false },
		] );
		expect( vectors ).toEqual( [ { x: 10, y: 0, width: 423, height: 174 } ] );
		expect( widestImage( [], [], vectors ) ).toBe( 423 );
		expect( widestImage( [ { width: 423 } ], [] ) ).toBe( widestImage( [], [], vectors ) );
	} );
} );

describe( 'typography', () => {
	const run = ( overrides: Partial< TypographyFact > = {} ): TypographyFact => ( {
		key: 'Hello', fontFamily: 'Brand, "Fallback Sans", serif', fontWeight: '400', fontSize: '16px', lineHeight: 'normal',
		letterSpacing: 'normal', advance: 41.23456, fontLoaded: false, primaryLoaded: true, top: 10.6, left: 4.4, ...overrides,
	} );

	it( 'parses computed lengths with their fallbacks', () => {
		expect( typographyStyles( [ run( { fontLoaded: true } ) ], [], [] ) ).toEqual( [ {
			key: 'Hello', fontFamily: 'Brand, "Fallback Sans", serif', fontWeight: '400', fontSize: 16, lineHeight: 19.2,
			letterSpacing: 0, advance: 41.23, loaded: true, primaryLoaded: true, top: 11, left: 4,
		} ] );
		expect( typographyStyles( [ run( { lineHeight: '24px', letterSpacing: '0.5px', fontSize: 'x' } ) ], [], [] )[ 0 ] )
			.toMatchObject( { fontSize: 0, lineHeight: 24, letterSpacing: 0.5 } );
	} );

	it.each( [
		[ 'fallback loaded', [ { family: 'Fallback Sans', status: 'loaded' } ], [], true ],
		[ 'fallback still loading', [ { family: '"Fallback Sans"', status: 'loading' } ], [], false ],
		[ 'fallback url() face failed', [ { family: 'Fallback Sans', status: 'error' } ], [ { family: '"Fallback Sans"', src: 'url(f.woff2)' } ], false ],
		[ 'fallback local()-only face failed', [ { family: 'Fallback Sans', status: 'error' } ], [ { family: '"Fallback Sans"', src: 'local("Arial")' } ], true ],
		[ 'unrelated face unloaded', [ { family: 'Other', status: 'unloaded' } ], [], true ],
		[ 'primary face is not a fallback', [ { family: 'Brand', status: 'loading' } ], [], true ],
	] )( 'loaded when the primary loaded and %s', ( _label, faces, rules, loaded ) => {
		expect( typographyStyles( [ run() ], rules, faces )[ 0 ].loaded ).toBe( loaded );
	} );

	it( 'requires the primary face unless the whole font checked', () => {
		expect( typographyStyles( [ run( { primaryLoaded: false } ) ], [], [] )[ 0 ].loaded ).toBe( false );
	} );

	it( 'treats a family as local-only only when every face is', () => {
		const families = localOnlyFamilies( [ { family: "'A'", src: 'local(A)' }, { family: 'B', src: 'local(B)' }, { family: 'B', src: 'local(B), url(b.woff)' } ] );
		expect( [ ...families ] ).toEqual( [ [ 'A', true ], [ 'B', false ] ] );
		expect( fallbackFacesSettled( 'X, "a,b", A', [ { family: 'a,b', status: 'loading' } ], families ) ).toBe( false );
	} );
} );

describe( 'visibleTextChars', () => {
	it( 'ignores zero-width format characters', () => {
		expect( visibleTextChars( 'Read more\u200b', [] ) ).toBe( visibleTextChars( 'Read more', [] ) );
	} );

	it.each( [
		[ 'plain stream', 'Hello   world', [], 'Helloworld'.length ],
		[ 'separators between boxes', 'Real Estate\nTech\nFounder', [], 'RealEstateTechFounder'.length ],
		[ 'clipped node removed', 'Skip Hello', [ { text: 'Skip', clipped: true } ], 5 ],
		[ 'only the occurrence in order is removed', 'Hi there Hi', [ { text: 'Hi', clipped: false }, { text: 'Hi', clipped: true } ], 'Hithere'.length ],
		[ 'closed select shows its label', 'Pick One Two Three', [ { text: 'One\nTwo\nThree', clipped: false, replacement: 'Two' } ], 'PickTwo'.length ],
		[ 'painted input label consumes no innerText', 'Send', [ { text: null, clipped: false, replacement: 'Send' }, { text: 'Send', clipped: true } ], 4 ],
		[ 'clipped input label is not inserted', 'Send', [ { text: null, clipped: true, replacement: 'Send' }, { text: 'Send', clipped: false } ], 4 ],
		[ 'input label between unseparated runs', 'AB', [ { text: 'A', clipped: false }, { text: null, clipped: false, replacement: 'X' }, { text: 'B', clipped: false } ], 'AXB'.length ],
		[ 'empty normalized input label adds nothing', 'AB', [ { text: 'A', clipped: false }, { text: null, clipped: false, replacement: ' \u200b ' }, { text: 'B', clipped: false } ], 'AB'.length ],
		[ 'capitalized node matched caselessly', 'Hello World', [ { text: 'world', clipped: true, caseless: true } ], 5 ],
		[ 'case-sensitive by default', 'Hello World', [ { text: 'world', clipped: true } ], 'HelloWorld'.length ],
		[ 'whitespace-only node ignored', 'A B', [ { text: '  ', clipped: true } ], 2 ],
	] )( '%s', ( _label, text, nodes, chars ) => {
		expect( visibleTextChars( text, nodes ) ).toBe( chars );
	} );
} );

describe( 'responsiveAnimations', () => {
	const animation = ( key: number, overrides: Partial< AnimationFact > = {} ): AnimationFact => ( { key, name: `a${ key }`, time: '0', state: 'paused', clock: true, ...overrides } );

	it( 'is empty when the scroll probe was skipped', () => {
		expect( responsiveAnimations( [ animation( 1 ) ], null ) ).toEqual( [] );
	} );

	it.each( [
		[ 'appeared', [], [ animation( 1 ) ], [ 'a1' ] ],
		[ 'unchanged', [ animation( 1 ) ], [ animation( 1 ) ], [] ],
		[ 'started', [ animation( 1 ) ], [ animation( 1, { state: 'running' } ) ], [ 'a1' ] ],
		[ 'seeked while paused', [ animation( 1 ) ], [ animation( 1, { time: '40' } ) ], [ 'a1' ] ],
		[ 'clock advance in flight', [ animation( 1, { state: 'running' } ) ], [ animation( 1, { state: 'finished', time: '90' } ) ], [] ],
		[ 'scroll-timeline progress', [ animation( 1, { state: 'running', clock: false } ) ], [ animation( 1, { state: 'running', clock: false, time: '20' } ) ], [ 'a1' ] ],
		[ 'clock rewound', [ animation( 1, { state: 'running', time: '50' } ) ], [ animation( 1, { state: 'running', time: '10' } ) ], [ 'a1' ] ],
	] )( '%s', ( _label, before, after, expected ) => {
		expect( responsiveAnimations( before, after ) ).toEqual( expected );
	} );
} );

describe( 'linkTargets', () => {
	const location = 'https://example.com/docs/?q=1';
	const anchors = [ { id: 'intro', name: null }, { id: '', name: 'legacy' }, { id: 'dup', name: null }, { id: 'x', name: 'dup' } ];

	it.each( [
		[ 'resolved fragment', [ { href: '#intro', rendered: true } ], [ { fragment: 'intro', resolved: true, targets: 1, rendered: true } ], [] ],
		[ 'a[name] target', [ { href: '#legacy', rendered: true } ], [ { fragment: 'legacy', resolved: true, targets: 1, rendered: true } ], [] ],
		[ 'duplicated target', [ { href: '#dup', rendered: true } ], [ { fragment: 'dup', resolved: true, targets: 2, rendered: true } ], [] ],
		[ 'unresolved, rendered by a later link', [ { href: '#gone', rendered: false }, { href: '#gone', rendered: true } ], [ { fragment: 'gone', resolved: false, targets: 0, rendered: true } ], [] ],
		[ 'only tabs link to it', [ { href: '#intro', rendered: true, tab: true }, { href: '#intro', rendered: true, tab: true } ], [ { fragment: 'intro', resolved: true, targets: 1, rendered: true, tab: true } ], [] ],
		[ 'a tab and an ordinary link', [ { href: '#intro', rendered: true, tab: true }, { href: '#intro', rendered: true, tab: false } ], [ { fragment: 'intro', resolved: true, targets: 1, rendered: true, tab: false } ], [] ],
		[ 'index.html names this document', [ { href: '/docs/index.html?q=1#intro', rendered: true } ], [ { fragment: 'intro', resolved: true, targets: 1, rendered: true } ], [ '/docs/index.html' ] ],
		[ 'fragment on another query is another page', [ { href: '/docs/#intro', rendered: true } ], [], [] ],
		[ 'fragment on another page', [ { href: '/about#team', rendered: true } ], [], [ '/about' ] ],
		[ 'other origin, bare hash and empty href', [ { href: 'https://other.test/x', rendered: true }, { href: '#', rendered: true }, { href: '', rendered: true } ], [], [] ],
		[ 'undecodable fragment', [ { href: '#%E0%A4%A', rendered: true } ], [], [] ],
		[ 'paths deduplicated', [ { href: '/a', rendered: true }, { href: '/a?x', rendered: true } ], [], [ '/a' ] ],
	] )( '%s', ( _label, links, hashTargets, internalPaths ) => {
		expect( linkTargets( location, links, anchors ) ).toEqual( { hashTargets, internalPaths } );
	} );

	it( 'offers only unresolved fragments to probe clicks', () => {
		const { hashTargets } = linkTargets( location, [ { href: '#intro', rendered: true }, { href: '#gone', rendered: true } ], anchors );
		expect( unresolvedFragments( hashTargets ) ).toEqual( [ 'gone' ] );
	} );
} );

describe( 'decidePageFacts → completeMeasurement', () => {
	const facts: PageFacts = {
		innerHeight: 900,
		images: [ image() ],
		backgrounds: [ { x: 0, y: 0, width: 640, height: 300, backgroundImage: 'url(hero.jpg)', hidden: false } ],
		vectors: [],
		menuButtons: [],
		typography: [],
		fontFaceRules: [],
		fontFaces: [],
		textNodes: [],
		bodyText: ' Title  text ',
		title: 'Home',
		animationsBefore: [ { key: 0, name: 'b', time: '0', state: 'paused', clock: true }, { key: 1, name: 'a', time: '0', state: 'paused', clock: true } ],
		animationsAfter: null,
		location: 'https://example.com/',
		links: [ { href: '#gone', rendered: true } ],
		anchors: [],
		tabPanels: [ 'team' ],
	};
	const document: DocumentFacts = {
		entranceTransitions: [ 'hero opacity' ],
		entranceTargets: [
			{ id: 'hero', loss: 'replay unavailable', animations: [ { css: true, documentTimeline: true, state: 'paused', currentTime: 0, infinite: false } ] },
			{ id: '', loss: 'source unavailable', animations: [ { css: true, documentTimeline: true, state: 'paused', currentTime: 0, infinite: true } ] },
		],
		docWidth: 1500,
		docHeight: 4000,
		quirks: false,
		innerWidth: 1440,
	};

	it( 'assembles the measured observation in its established shape', () => {
		const decisions = decidePageFacts( facts );
		const measured = completeMeasurement( decisions, { sources: [ 'https://example.com/a.jpg' ], hashes: [ null ] }, [ 'gone' ], document );
		expect( Object.keys( measured ) ).toEqual( [
			'title', 'textChars', 'widestImage', 'images', 'backgrounds', 'typography', 'animations', 'responsiveAnimations',
			'entranceTransitions', 'entranceLosses', 'entranceUnrevealed', 'docWidth', 'docHeight', 'quirks', 'overflow', 'hashTargets', 'tabPanels', 'internalPaths',
		] );
		expect( measured ).toMatchObject( {
			title: 'Home',
			textChars: 9,
			widestImage: 640,
			animations: [ 'a', 'b' ],
			responsiveAnimations: [],
			entranceLosses: [ 'hero: replay unavailable', 'anonymous target: source unavailable' ],
			entranceUnrevealed: [ 'hero: replay unavailable' ],
			overflow: true,
			hashTargets: [ { fragment: 'gone', resolved: true, targets: 0, rendered: true } ],
			tabPanels: [ 'team' ],
			internalPaths: [],
		} );
		expect( decisions.hashTargets[ 0 ].resolved ).toBe( false );
		expect( completeMeasurement( decisions, { sources: [], hashes: [] }, [], { ...document, docWidth: 1440 } ).overflow ).toBe( false );
	} );
} );
