import { createHash } from 'node:crypto';
import type { CheerioAPI } from 'cheerio';
import type { AnyNode } from 'domhandler';
import { positionalChainResolver, positionalSelectorPath } from '../positional-selector.js';
import { parseLocatedStructure } from '../site-includes.js';
import { LAYOUT_GEOMETRY_CAPTURE_SCHEMA, LAYOUT_GEOMETRY_PROOF_SCHEMA } from '../diagnostics/schemas.js';

const MAX_CANDIDATES = 64;
const MAX_VIEWPORTS = 8;

export interface GeometryBox {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface GeometryObservation {
	wrapperIdentity: string;
	targetIdentity: string;
	viewport: number;
	state: 'default';
	wrapper: GeometryBox;
	target: GeometryBox;
	simulated: GeometryBox;
	facts: { display: string; position: string; visibility: string; childCount: number };
	/**
	 * `selectors`: the wrapper was really removed in the live page and the
	 * target and every descendant box held, so no author selector through
	 * the wrapper changes layout. Absent in sidecars that predate the check.
	 */
	invariants: { selectors?: boolean; runtime: boolean; semantics: boolean };
}

export interface GeometryCapture {
	schema: typeof LAYOUT_GEOMETRY_CAPTURE_SCHEMA;
	observations: GeometryObservation[];
	omissions: Record< string, number >;
}

interface GeometryInput {
	sourcePath: string;
	html: string;
	identityHtml: string;
	observations: GeometryObservation[];
}

interface DocumentGeometry {
	nodeForSelector: ( selector: string ) => AnyNode | undefined;
	intervalFor: ( node: AnyNode ) => { start: number; end: number } | undefined;
}

interface GeometryCandidate {
	sourcePath: string;
	wrapperIdentity: string;
	targetIdentity: string;
	selector: string;
	targetSelector: string;
	sourceHash: string;
	ordered: GeometryObservation[];
	subtreeStart: number;
	subtreeEnd: number;
	wrapperDepth: number;
	deepestChainImpact: number;
	kind: 'article_image_well' | 'generic';
	/** Same wrapper and target subtrees, wherever they sit: repeated chrome. */
	repeatKey: string;
}

function hash( value: string ): string {
	return createHash( 'sha256' ).update( value ).digest( 'hex' );
}

function stableId( sourcePath: string, selector: string ): string {
	return `node-${ hash( `${ sourcePath }\0${ selector }` ).slice( 0, 24 ) }`;
}

/** Index a document's `data-blocks-engine-capture-geometry-id` tokens once. */
function geometryIdentityIndex( $: CheerioAPI ): Map< string, AnyNode[] > {
	const index = new Map< string, AnyNode[] >();
	for ( const node of $( '[data-blocks-engine-capture-geometry-id]' ).toArray() ) {
		const value = node.type === 'tag' ? node.attribs[ 'data-blocks-engine-capture-geometry-id' ] ?? '' : '';
		for ( const token of new Set( value.split( /[ \t\n\f\r]+/ ).filter( Boolean ) ) ) {
			const nodes = index.get( token ) ?? [];
			nodes.push( node );
			index.set( token, nodes );
		}
	}
	return index;
}

function selectorForIdentity( identities: ReadonlyMap< string, AnyNode[] >, identity: string ): string | undefined {
	// Identities are attribute tokens; one with selector syntax never matched.
	if ( ! identity || /[\s"\\]/.test( identity ) ) return undefined;
	const nodes = identities.get( identity );
	if ( nodes?.length !== 1 || nodes[ 0 ]!.type !== 'tag' ) return undefined;
	// Body-relative, without a prefix; outside `<body>` the walk reaches the root.
	let body: AnyNode | null = nodes[ 0 ]!;
	while ( body?.type === 'tag' && body.name !== 'body' ) body = body.parent?.type === 'tag' ? body.parent : null;
	return positionalSelectorPath( nodes[ 0 ]!, { stop: body?.type === 'tag' ? body : null } ) || undefined;
}

function sameBox( left: GeometryBox, right: GeometryBox ): boolean {
	return [ 'x', 'y', 'width', 'height' ].every(
		( key ) => Math.abs( left[ key as keyof GeometryBox ] - right[ key as keyof GeometryBox ] ) <= 1
	);
}

function elementDepth( node: AnyNode ): number {
	let depth = 0;
	let current: AnyNode | null = node;
	while ( current?.type === 'tag' && current.name !== 'body' ) {
		depth++;
		current = current.parent?.type === 'tag' ? current.parent : null;
	}
	return depth;
}

function collectDocumentGeometry( html: string ): DocumentGeometry {
	const $ = parseLocatedStructure( html );
	const intervals = new Map< AnyNode, { start: number; end: number } >();
	let position = 0;
	const visit = ( node: AnyNode ) => {
		const start = position++;
		for ( const child of 'children' in node ? node.children : [] ) visit( child );
		if ( node.type === 'tag' ) intervals.set( node, { start, end: position } );
	};
	visit( $.root()[ 0 ] );
	return {
		nodeForSelector: positionalChainResolver( $ ),
		intervalFor: ( node ) => intervals.get( node ),
	};
}

/**
 * A digest of the wrapper's subtree without capture bookkeeping attributes, so
 * the same chrome captured on two routes yields the same fingerprint. Digests
 * are memoized per node: nested candidates hash each node once.
 */
function subtreeFingerprint( node: AnyNode, digests: Map< AnyNode, string > ): string {
	if ( node.type === 'text' ) return hash( node.data );
	if ( node.type !== 'tag' ) return '';
	const known = digests.get( node );
	if ( known !== undefined ) return known;
	const attributes = Object.entries( node.attribs )
		.filter( ( [ name ] ) => ! name.startsWith( 'data-blocks-engine-' ) )
		.sort( ( [ left ], [ right ] ) => left.localeCompare( right ) );
	const digest = hash(
		JSON.stringify( [ node.name, attributes, node.children.map( ( child ) => subtreeFingerprint( child, digests ) ) ] )
	);
	digests.set( node, digest );
	return digest;
}

/** Levels of element descendants under `node`, counting `node` itself. */
function subtreeHeight( node: AnyNode ): number {
	let height = 0;
	for ( const child of 'children' in node ? node.children : [] )
		if ( child.type === 'tag' ) height = Math.max( height, subtreeHeight( child ) );
	return height + 1;
}

function overlapsSelectedWrapper(
	selectedWrappers: Array< { start: number; end: number } >,
	wrapper: { start: number; end: number }
): boolean {
	for ( const selected of selectedWrappers ) {
		if (
			( selected.start <= wrapper.start && wrapper.end <= selected.end ) ||
			( wrapper.start <= selected.start && selected.end <= wrapper.end )
		)
			return true;
	}
	return false;
}

/**
 * Accept only measurements that remain valid against the final exported HTML.
 * This sidecar deliberately contains selectors, not browser-only marker attributes.
 */
export function buildLayoutGeometryProof(
	inputs: GeometryInput[] | ( () => Iterable< GeometryInput > )
): {
	proof?: Record< string, unknown >;
	report: Record< string, unknown >;
} {
	const nodes: Array< Record< string, unknown > > = [];
	const nodeIds = new Set< string >();
	const reductions: Array< Record< string, unknown > > = [];
	const candidates: GeometryCandidate[] = [];
	const omissions: Record< string, number > = {};
	const omit = ( code: string ) => ( omissions[ code ] = ( omissions[ code ] ?? 0 ) + 1 );
	const orderedInputs =
		typeof inputs === 'function'
			? inputs()
			: [ ...inputs ].sort( ( left, right ) => left.sourcePath.localeCompare( right.sourcePath ) );

	for ( const input of orderedInputs ) {
		const document = collectDocumentGeometry( input.html );
		const identityDocument = geometryIdentityIndex( parseLocatedStructure( input.identityHtml ) );
		const sourceHash = hash( input.html );
		const digests = new Map< AnyNode, string >();
		const byPair = new Map< string, GeometryObservation[] >();
		for ( const observation of input.observations ) {
			const key = `${ observation.wrapperIdentity }\0${ observation.targetIdentity }`;
			byPair.set( key, [ ...( byPair.get( key ) ?? [] ), observation ] );
		}
		for ( const [ key, observations ] of [ ...byPair.entries() ].sort( ( left, right ) =>
			left[ 0 ].localeCompare( right[ 0 ] )
		) ) {
			const [ wrapperIdentity, targetIdentity ] = key.split( '\0' );
			const selector = selectorForIdentity( identityDocument, wrapperIdentity );
			const targetSelector = selectorForIdentity( identityDocument, targetIdentity );
			if (
				! selector ||
				! targetSelector ||
				! document.nodeForSelector( selector ) ||
				! document.nodeForSelector( targetSelector )
			) {
				omit( 'source_node_missing' );
				continue;
			}
			const viewports = new Map< number, GeometryObservation >();
			for ( const observation of observations ) {
				if ( viewports.has( observation.viewport ) || observation.state !== 'default' ) {
					omit( 'viewport_state_duplicate' );
					continue;
				}
				viewports.set( observation.viewport, observation );
			}
			if ( viewports.size < 1 || viewports.size > MAX_VIEWPORTS ) {
				omit( 'viewport_bounds_invalid' );
				continue;
			}
			const ordered = [ ...viewports.values() ].sort(
				( left, right ) => left.viewport - right.viewport
			);
			if (
				ordered.some(
					( observation ) =>
						observation.invariants.selectors !== true ||
						! observation.invariants.runtime ||
						! observation.invariants.semantics ||
						! sameBox( observation.wrapper, observation.target ) ||
						! sameBox( observation.target, observation.simulated )
				)
			) {
				omit( 'geometry_or_invariant_unproven' );
				continue;
			}
			const wrapperNode = document.nodeForSelector( selector );
			const wrapperInterval = wrapperNode && document.intervalFor( wrapperNode );
			if ( ! wrapperNode || ! wrapperInterval ) {
				omit( 'source_node_missing' );
				continue;
			}
			const wrapperDepth = elementDepth( wrapperNode );
			const targetNode = document.nodeForSelector( targetSelector );
			let insideArticle = false;
			let ancestor: AnyNode | null = wrapperNode;
			while ( ancestor?.type === 'tag' ) {
				if ( ancestor.name === 'article' ) insideArticle = true;
				ancestor = ancestor.parent?.type === 'tag' ? ancestor.parent : null;
			}
			const kind = insideArticle && targetNode?.type === 'tag' &&
				/^(img|picture)$/.test( targetNode.name )
				? 'article_image_well'
				: 'generic';
			const deepestChainImpact = subtreeHeight( wrapperNode );
			candidates.push( {
				sourcePath: input.sourcePath,
				wrapperIdentity,
				targetIdentity,
				selector,
				targetSelector,
				sourceHash,
				ordered,
				subtreeStart: wrapperInterval.start,
				subtreeEnd: wrapperInterval.end,
				wrapperDepth,
				deepestChainImpact,
				kind,
				repeatKey: `${ subtreeFingerprint( wrapperNode, digests ) }\0${ subtreeFingerprint( targetNode!, digests ) }`,
			} );
		}
	}

	const candidateOrder = ( left: GeometryCandidate, right: GeometryCandidate ) =>
		right.deepestChainImpact - left.deepestChainImpact ||
		right.wrapperDepth - left.wrapperDepth ||
		`${ left.wrapperIdentity }\0${ left.targetIdentity }`.localeCompare(
			`${ right.wrapperIdentity }\0${ right.targetIdentity }`
		);
	const queues = new Map< string, GeometryCandidate[] >();
	for ( const candidate of candidates ) {
		queues.set( candidate.sourcePath, [
			...( queues.get( candidate.sourcePath ) ?? [] ),
			candidate,
		] );
	}
	for ( const queue of queues.values() ) queue.sort( candidateOrder );
	// A wrapper repeated across routes (shared chrome) is admitted on every
	// route that proved it or on none: reducing it on some routes only would
	// give the same chrome two shapes and split its shared template part.
	const repeats = new Map< string, GeometryCandidate[] >();
	for ( const candidate of candidates )
		repeats.set( candidate.repeatKey, [ ...( repeats.get( candidate.repeatKey ) ?? [] ), candidate ] );
	const decided = new Set< string >();
	const selected: GeometryCandidate[] = [];
	const selectedWrappersBySource = new Map< string, Array< { start: number; end: number } > >();
	const overlaps = ( candidate: GeometryCandidate ) =>
		overlapsSelectedWrapper( selectedWrappersBySource.get( candidate.sourcePath ) ?? [], {
			start: candidate.subtreeStart,
			end: candidate.subtreeEnd,
		} );
	const admit = ( candidate: GeometryCandidate ): boolean => {
		const group = repeats.get( candidate.repeatKey )!;
		if ( decided.has( candidate.repeatKey ) ) return false;
		decided.add( candidate.repeatKey );
		if ( group.some( overlaps ) ) {
			for ( const _member of group ) omit( 'overlapping_reduction_unproven' );
			return false;
		}
		if ( selected.length + group.length > MAX_CANDIDATES ) {
			for ( const _member of group ) omit( 'candidate_limit' );
			return false;
		}
		for ( const member of group ) {
			selectedWrappersBySource.set( member.sourcePath, [
				...( selectedWrappersBySource.get( member.sourcePath ) ?? [] ),
				{ start: member.subtreeStart, end: member.subtreeEnd },
			] );
			selected.push( member );
		}
		return true;
	};
	const sourcePaths = [ ...queues.keys() ].sort();
	while ( selected.length < MAX_CANDIDATES ) {
		let progress = false;
		for ( const sourcePath of sourcePaths ) {
			const queue = queues.get( sourcePath )!;
			let candidate = queue.shift();
			while ( candidate && ! admit( candidate ) ) candidate = queue.shift();
			if ( ! candidate ) continue;
			progress = true;
			if ( selected.length >= MAX_CANDIDATES ) break;
		}
		if ( ! progress ) break;
	}
	for ( const queue of queues.values() ) {
		for ( const candidate of queue ) if ( ! decided.has( candidate.repeatKey ) ) omit( 'candidate_limit' );
	}

	for ( const candidate of selected.sort( ( left, right ) =>
		`${ left.sourcePath }\0${ left.wrapperIdentity }\0${ left.targetIdentity }`.localeCompare(
			`${ right.sourcePath }\0${ right.wrapperIdentity }\0${ right.targetIdentity }`
		)
	) ) {
		const wrapper = stableId( candidate.sourcePath, candidate.selector );
		const target = stableId( candidate.sourcePath, candidate.targetSelector );
		const boxesFor = ( box: 'wrapper' | 'target' ) =>
			candidate.ordered.map( ( observation ) => ( {
				viewport: observation.viewport,
				state: observation.state,
				source: observation[ box ],
				simulated: observation.simulated,
			} ) );
		for ( const node of [
			{
				id: wrapper,
				source_path: candidate.sourcePath,
				source_hash: candidate.sourceHash,
				selector: candidate.selector,
				boxes: boxesFor( 'wrapper' ),
			},
			{
				id: target,
				source_path: candidate.sourcePath,
				source_hash: candidate.sourceHash,
				selector: candidate.targetSelector,
				boxes: boxesFor( 'target' ),
			},
		] ) {
			if ( nodeIds.has( node.id ) ) continue;
			nodeIds.add( node.id );
			nodes.push( node );
		}
		reductions.push( {
			wrapper,
			target,
			kind: candidate.kind,
			invariants: {
				selectors: candidate.ordered.every( ( observation ) => observation.invariants.selectors === true ),
				runtime: true,
				semantics: true,
				viewports: true,
			},
			corrective_css: {
				declarations: [ { property: 'display', value: candidate.ordered[ 0 ].facts.display } ],
			},
		} );
	}

	return {
		...( reductions.length > 0
			? { proof: { schema: LAYOUT_GEOMETRY_PROOF_SCHEMA, nodes, reductions } }
			: {} ),
		report: {
			schema: LAYOUT_GEOMETRY_PROOF_SCHEMA,
			accepted_reductions: reductions.length,
			omissions,
		},
	};
}
