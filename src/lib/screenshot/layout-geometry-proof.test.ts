import { describe, expect, it } from 'vitest';
import { buildLayoutGeometryProof } from './layout-geometry-proof.js';

const html = '<main><div><section>Copy</section></div></main>';
const identityHtml = html
	.replace( '<div>', '<div data-blocks-engine-capture-geometry-id="wrapper-0">' )
	.replace( '<section>', '<section data-blocks-engine-capture-geometry-id="target-0">' );
const observation = ( viewport: number ) => ( {
	wrapperIdentity: 'wrapper-0',
	targetIdentity: 'target-0',
	viewport,
	state: 'default' as const,
	wrapper: { x: 0, y: 0, width: 100, height: 24 },
	target: { x: 0, y: 0, width: 100, height: 24 },
	simulated: { x: 0, y: 0, width: 100, height: 24 },
	facts: { display: 'block', position: 'static', visibility: 'visible', childCount: 1 },
	invariants: { selectors: true, runtime: true, semantics: true },
} );

function deepInput( sourcePath: string, candidates: number ) {
	const wrappers = Array.from( { length: candidates }, ( _, index ) => `wrapper-${ index }` );
	const html = `<main>${ '<div>'.repeat( candidates ) }<section>Copy</section>${ '</div>'.repeat(
		candidates
	) }</main>`;
	const identityHtml = `<main>${ wrappers
		.map( ( identity ) => `<div data-blocks-engine-capture-geometry-id="${ identity }">` )
		.join( '' ) }<section data-blocks-engine-capture-geometry-id="target">Copy</section>${ '</div>'.repeat(
		candidates
	) }</main>`;
	return {
		sourcePath,
		html,
		identityHtml,
		observations: wrappers.map( ( wrapperIdentity ) => ( {
			...observation( 1440 ),
			wrapperIdentity,
			targetIdentity: 'target',
		} ) ),
	};
}

describe( 'buildLayoutGeometryProof', () => {
	it( 'is deterministic across source order and preserves desktop/mobile boxes', () => {
		const input = {
			sourcePath: 'website/index.html',
			html,
			identityHtml,
			observations: [ observation( 1440 ), observation( 390 ) ],
		};
		const first = buildLayoutGeometryProof( [ input ] );
		const second = buildLayoutGeometryProof( [
			{ ...input, observations: [ observation( 390 ), observation( 1440 ) ] },
		] );
		expect( first.proof ).toEqual( second.proof );
		expect(
			( first.proof as { nodes: Array< { boxes: unknown[] } > } ).nodes[ 0 ].boxes
		).toHaveLength( 2 );
	} );

	it( 'identifies only article-contained image wells in reductions', () => {
		const articleHtml = '<article><div><img src="photo.jpg"></div></article>';
		const articleIdentityHtml = articleHtml
			.replace( '<div>', '<div data-blocks-engine-capture-geometry-id="wrapper-0">' )
			.replace( '<img', '<img data-blocks-engine-capture-geometry-id="target-0"' );
		const imageObservation = {
			...observation( 1440 ),
			wrapper: { x: 0, y: 0, width: 100, height: 24 },
			target: { x: 0, y: 0, width: 100, height: 24 },
			simulated: { x: 0, y: 0, width: 100, height: 24 },
		};
		const result = buildLayoutGeometryProof( [ {
			sourcePath: 'website/article.html',
			html: articleHtml,
			identityHtml: articleIdentityHtml,
			observations: [ imageObservation ],
		} ] );
		expect( ( result.proof as { reductions: Array< { kind: string } > } ).reductions[ 0 ].kind )
			.toBe( 'article_image_well' );
	} );

	it( 'preserves nested DOM-subtree overlap semantics without retaining documents', () => {
		const nestedHtml = '<main><div><div><section>Copy</section></div></div></main>';
		const nestedIdentityHtml = nestedHtml
			.replace(
				'<div><div>',
				'<div data-blocks-engine-capture-geometry-id="wrapper-0"><div data-blocks-engine-capture-geometry-id="target-0 wrapper-1">'
			)
			.replace( '<section>', '<section data-blocks-engine-capture-geometry-id="target-1">' );
		const proof = buildLayoutGeometryProof( [
			{
				sourcePath: 'website/index.html',
				html: nestedHtml,
				identityHtml: nestedIdentityHtml,
				observations: [
					observation( 1440 ),
					{ ...observation( 1440 ), wrapperIdentity: 'wrapper-1', targetIdentity: 'target-1' },
				],
			},
		] );
		expect(
			( proof.proof as { reductions: unknown[]; nodes: unknown[] } ).reductions
		).toHaveLength( 1 );
		expect( ( proof.proof as { reductions: unknown[]; nodes: unknown[] } ).nodes ).toHaveLength(
			2
		);
		expect( proof.report.omissions ).toEqual( { overlapping_reduction_unproven: 1 } );
	} );

	it( 'omits missing selectors, stale resume observations, and out-of-bounds candidates', () => {
		const missing = buildLayoutGeometryProof( [
			{
				sourcePath: 'website/index.html',
				html,
				identityHtml: html,
				observations: [ observation( 1440 ) ],
			},
		] );
		expect( missing.proof ).toBeUndefined();
		expect( missing.report.omissions ).toMatchObject( { source_node_missing: 1 } );

		const stale = buildLayoutGeometryProof( [
			{
				sourcePath: 'website/index.html',
				html,
				identityHtml,
				observations: [
					{ ...observation( 1440 ), simulated: { x: 2, y: 0, width: 100, height: 24 } },
				],
			},
		] );
		expect( stale.proof ).toBeUndefined();
		expect( stale.report.omissions ).toMatchObject( { geometry_or_invariant_unproven: 1 } );

		// Sidecars measured before real wrapper removal never proved selectors.
		const unprovenSelectors = buildLayoutGeometryProof( [
			{
				sourcePath: 'website/index.html',
				html,
				identityHtml,
				observations: [ { ...observation( 1440 ), invariants: { runtime: true, semantics: true } } ],
			},
		] );
		expect( unprovenSelectors.proof ).toBeUndefined();
		expect( unprovenSelectors.report.omissions ).toMatchObject( { geometry_or_invariant_unproven: 1 } );

		const bounded = buildLayoutGeometryProof( [
			{
				sourcePath: 'website/index.html',
				html,
				identityHtml,
				observations: Array.from( { length: 9 }, ( _, index ) => observation( index + 1 ) ),
			},
		] );
		expect( bounded.proof ).toBeUndefined();
		expect( bounded.report.omissions ).toMatchObject( { viewport_bounds_invalid: 1 } );
	} );

	it( 'reduces a wrapper repeated across routes on every route or on none', () => {
		// Every route repeats the banner; on half of them a deeper body wrapper
		// outranks it, so the shared budget runs out mid-way through the banner.
		const route = ( index: number ) => {
			const body = index % 2 === 0 ? `<div g="b"><section g="t2"><span>Copy ${ index }</span></section></div>` : '';
			const identityHtml = `<header><div g="w"><p g="t">Warranty</p></div></header><main>${ body }</main>`;
			return {
				sourcePath: `website/route-${ String( index ).padStart( 2, '0' ) }.html`,
				html: identityHtml.replace( / g="[^"]+"/g, '' ),
				identityHtml: identityHtml.replace( / g="([^"]+)"/g, ' data-blocks-engine-capture-geometry-id="$1"' ),
				observations: [
					{ ...observation( 1440 ), wrapperIdentity: 'w', targetIdentity: 't' },
					...( body ? [ { ...observation( 1440 ), wrapperIdentity: 'b', targetIdentity: 't2' } ] : [] ),
				],
			};
		};
		const proof = buildLayoutGeometryProof( Array.from( { length: 60 }, ( _, index ) => route( index ) ) ).proof as {
			nodes: Array< { id: string; source_path: string; selector: string } >;
			reductions: Array< { wrapper: string } >;
		};
		const nodesById = new Map( proof.nodes.map( ( node ) => [ node.id, node ] ) );
		const bannerRoutes = proof.reductions
			.map( ( reduction ) => nodesById.get( reduction.wrapper )! )
			.filter( ( node ) => node.selector.startsWith( 'header' ) );
		expect( [ 0, 60 ] ).toContain( bannerRoutes.length );
	} );

	it( 'allocates deterministically across documents without combining nested reductions', () => {
		const inputs = [
			deepInput( 'website/a-early.html', 70 ),
			deepInput( 'website/b-later.html', 70 ),
			deepInput( 'website/c-latest.html', 70 ),
		];
		const first = buildLayoutGeometryProof( inputs );
		const second = buildLayoutGeometryProof( [ ...inputs ].reverse() );
		expect( first ).toEqual( second );
		expect( first.report ).toMatchObject( {
			accepted_reductions: 3,
			omissions: { overlapping_reduction_unproven: 207 },
		} );

		const proof = first.proof as {
			nodes: Array< { id: string; source_path: string; selector: string } >;
			reductions: Array< { wrapper: string } >;
		};
		const nodesById = new Map( proof.nodes.map( ( node ) => [ node.id, node ] ) );
		const selectedSources = new Set(
			proof.reductions.map( ( reduction ) => nodesById.get( reduction.wrapper )!.source_path )
		);
		expect( selectedSources ).toEqual(
			new Set( [ 'website/a-early.html', 'website/b-later.html', 'website/c-latest.html' ] )
		);

		expect( proof.reductions ).toHaveLength( 3 );
	} );
} );
