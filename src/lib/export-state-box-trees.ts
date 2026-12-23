/**
 * Binds an opened panel's recorded observations (`panel-box-trees.ts`) to the
 * markup `interaction-states.json` ships. Runs after every markup rewrite: the
 * final markup is stamped with state-scoped node ids and hashed, and an
 * observation whose tags or tree it no longer matches is dropped.
 *
 * Evidence goes to the report's top-level `stateBoxTrees`, keyed by content, so
 * a state many pages ship is described once. Replay markup inside the exported
 * pages stays unstamped. See docs/contracts/capture-evidence.md.
 */
import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { compactBoxTree, localizeBoxTreeUrls, MAX_BOX_TREE_FILE_BYTES, type BoxTreeUrlLocalizer, type CompactExportBoxTree } from './export-box-trees.js';
import { STATE_BOX_TREE_NAMES } from './capture-vocabulary.js';
import type { RouteDiagnostic } from './capture-export-routes.js';
import { BOX_TREE_SCHEMA } from './diagnostics/schemas.js';
import { boxChildren, boxElements, NODE_ID_ATTRIBUTE, type BoxTree } from './screenshot/box-tree.js';
import type { CapturedComponent } from './screenshot/component-states.js';
import { expandPanelNode, readPanelObservation, type PanelBoxTree, type PanelObservation } from './screenshot/panel-box-trees.js';
import { scriptlessHash } from './screenshot/scriptless-hash.js';

type CapturedState = CapturedComponent[ 'states' ][ number ];
/** A state as exported: `boxTree` names an entry of the report's `stateBoxTrees`. */
export type ExportedState = Omit< CapturedState, 'boxTree' > & { boxTree?: { ref: string } };
type ComponentPage = { sourceUrl: string; components: CapturedComponent[] };

interface BoundPanel { ref: string; html: string; tree: CompactExportBoxTree; bytes: number }
interface BoundState { url: string; control: string; bound?: BoundPanel }

export interface BoundStates< T extends ComponentPage > {
	pages: readonly T[];
	states: ReadonlyMap< CapturedState, BoundState >;
	diagnostics: RouteDiagnostic[];
}

const sha256 = ( value: string ) => createHash( 'sha256' ).update( value ).digest( 'hex' );
const unproven = ( url: string, control: string, reason: string ): RouteDiagnostic => ( { code: 'interaction_box_tree_unproven', url, reason: `${ control }: ${ reason }` } );

/** The markup a state's evidence describes: its opened panel. */
function statePanel( state: CapturedState ): { html: string; boxTree: PanelBoxTree; truncated?: boolean } | undefined {
	const dialog = state.evidence?.dialog;
	if ( dialog ) return dialog.boxTree && { html: dialog.html, boxTree: dialog.boxTree, truncated: dialog.htmlTruncated };
	return state.boxTree && { html: state.html, boxTree: state.boxTree };
}

/** Why an observation does not describe this markup. */
function panelMismatch( $: cheerio.CheerioAPI, observation: PanelObservation ): string | undefined {
	const elements = boxElements( $ ) as Element[];
	if ( elements.length !== observation.nodes.length ) return `${ observation.nodes.length } elements observed, ${ elements.length } exported`;
	for ( const [ index, node ] of observation.nodes.entries() ) {
		const element = elements[ index ]!;
		if ( element.name.toLowerCase() !== node.tag.toLowerCase() ) return `node ${ index } was observed as ${ node.tag }, exported as ${ element.name }`;
		if ( boxChildren( $, element ).join() !== node.children.map( child => `n${ child }` ).join() ) return `the children of node ${ index } moved`;
	}
	return undefined;
}

function bindPanel( captureRoot: string, html: string, boxTree: PanelBoxTree, url: string, localize: BoxTreeUrlLocalizer | undefined, report: ( reason: string ) => void ): BoundPanel | undefined {
	const viewports = Object.entries( boxTree.viewports ?? {} );
	if ( ! viewports.length ) return undefined;
	const $ = cheerio.load( html, null, false );
	const elements = boxElements( $ );
	elements.forEach( ( element, index ) => $( element ).attr( NODE_ID_ATTRIBUTE, `n${ index }` ) );
	const kept = viewports.flatMap( ( [ name, viewport ] ) => {
		const observation = readPanelObservation( captureRoot, viewport.ref );
		const mismatch = observation ? panelMismatch( $, observation ) : 'its stored observation is missing';
		if ( mismatch ) report( `${ name }: ${ mismatch }` );
		return observation && ! mismatch ? [ { name, viewport, observation } ] : [];
	} );
	if ( ! kept.length ) return undefined;
	// Page ids are `n<number>`, or prefixed with a device name. This prefix is
	// the state's own content, so only the same state repeats it.
	const prefix = `${ STATE_BOX_TREE_NAMES.nodeIdPrefix }${ sha256( JSON.stringify( [ html, kept.map( ( { name, viewport } ) => [ name, viewport.ref ] ) ] ) ).slice( 0, 16 ) }:n`;
	elements.forEach( ( element, index ) => $( element ).attr( NODE_ID_ATTRIBUTE, prefix + index ) );
	const stamped = $.html();
	const nodes: BoxTree[ 'nodes' ] = Object.fromEntries( kept[ 0 ]!.observation.nodes.map( ( { children }, index ) => [ prefix + index, {
		children: children.map( child => prefix + child ),
		viewports: Object.fromEntries( kept.map( ( { name, observation } ) => [ name, expandPanelNode( observation, observation.nodes[ index ]!.box ) ] ) ),
	} ] ) );
	const tree: BoxTree = {
		schema: BOX_TREE_SCHEMA, source_path: 'interaction-states.json',
		source_hash: sha256( stamped ), scriptless_source_hash: scriptlessHash( stamped ),
		viewports: Object.fromEntries( kept.map( ( { name, viewport } ) => [ name, { width: viewport.width, height: viewport.height } ] ) ), nodes,
	};
	const compact = compactBoxTree( localize ? localizeBoxTreeUrls( tree, url, localize ) : tree );
	const json = JSON.stringify( compact );
	return { ref: `sha256:${ sha256( json ) }`, html: stamped, tree: compact, bytes: Buffer.byteLength( json ) };
}

export function bindStateBoxTrees< T extends ComponentPage >( captureRoot: string, pages: readonly T[], localize?: BoxTreeUrlLocalizer ): BoundStates< T > {
	const states = new Map< CapturedState, BoundState >();
	const diagnostics = new Map< string, RouteDiagnostic >();
	// Pages sharing a state share its evidence object and its strings.
	const cache = new Map< string, { bound?: BoundPanel; reasons: string[] } >();
	for ( const page of pages ) for ( const component of page.components ) for ( const state of component.states ) {
		const panel = statePanel( state );
		if ( ! panel ) continue;
		const control = state.evidence?.trigger.label || component.selector;
		const key = JSON.stringify( [ panel.html, panel.boxTree ] );
		let result = cache.get( key );
		if ( ! result ) {
			const reasons = [ ...( panel.boxTree.unproven ?? [] ) ];
			result = { reasons };
			if ( panel.truncated ) reasons.push( 'the panel markup was truncated' );
			else {
				try {
					result.bound = bindPanel( captureRoot, panel.html, panel.boxTree, page.sourceUrl, localize, reason => reasons.push( reason ) );
				} catch ( error ) {
					reasons.push( error instanceof Error ? error.message : String( error ) );
				}
			}
			cache.set( key, result );
		}
		for ( const reason of result.reasons ) {
			const row = unproven( page.sourceUrl, control, reason );
			diagnostics.set( JSON.stringify( row ), row );
		}
		states.set( state, { url: page.sourceUrl, control, bound: result.bound } );
	}
	return { pages, states, diagnostics: [ ...diagnostics.values() ] };
}

/** The state as shipped: stamped where its evidence ships, otherwise its captured markup. */
function exportState( state: CapturedState, bound: BoundPanel | undefined ): ExportedState {
	const { boxTree: _boxTree, ...rest } = state;
	const dialog = state.evidence?.dialog;
	if ( ! dialog ) return bound ? { ...rest, html: bound.html, boxTree: { ref: bound.ref } } : rest;
	const { boxTree: _dialogBoxTree, ...panel } = dialog;
	if ( ! bound ) return { ...rest, evidence: { ...state.evidence!, dialog: panel } };
	return {
		...rest,
		// The state's own markup is the panel, or the trigger followed by it.
		html: dialog.html && state.html.endsWith( dialog.html ) ? state.html.slice( 0, state.html.length - dialog.html.length ) + bound.html : state.html,
		evidence: { ...state.evidence!, dialog: {
			...panel, html: bound.html,
			// Consumers verify a complete panel's byte count against its markup.
			...( dialog.htmlBytes === Buffer.byteLength( dialog.html ) ? { htmlBytes: Buffer.byteLength( bound.html ) } : {} ),
		} },
		boxTree: { ref: bound.ref },
	};
}

/**
 * The report's file content. An importer refuses any file over its per-file
 * limit, so when evidence would push the report past it the largest evidence is
 * left out first, and those states ship as they did without evidence.
 */
export function serializeInteractionStates< T extends ComponentPage >( input: BoundStates< T >, report: ( pages: Array< Omit< T, 'components' > & { components: CapturedComponent[] } > ) => object, maxFileBytes = MAX_BOX_TREE_FILE_BYTES ): { content: string; diagnostics: RouteDiagnostic[] } {
	const trees = new Map< string, BoundPanel >();
	for ( const { bound } of input.states.values() ) if ( bound ) trees.set( bound.ref, bound );
	const dropped = new Set< string >();
	for ( ;; ) {
		const shipped = [ ...trees.values() ].filter( bound => ! dropped.has( bound.ref ) );
		const pages = input.pages.map( page => ( { ...page, components: page.components.map( component => ( { ...component, states: component.states.map( state => {
			const bound = input.states.get( state )?.bound;
			return exportState( state, bound && ! dropped.has( bound.ref ) ? bound : undefined );
		} ) } ) ) as CapturedComponent[] } ) );
		let content = JSON.stringify( report( pages ), null, 2 );
		// One line: indenting thousands of style values would double their size.
		if ( shipped.length ) content = `${ content.slice( 0, -2 ) },\n  ${ JSON.stringify( STATE_BOX_TREE_NAMES.reportKey ) }: ${ JSON.stringify( Object.fromEntries( shipped.map( bound => [ bound.ref, bound.tree ] ) ) ) }\n}`;
		content += '\n';
		let excess = Buffer.byteLength( content ) - maxFileBytes;
		if ( excess <= 0 || ! shipped.length ) {
			const diagnostics = [ ...input.states.values() ].flatMap( ( { url, control, bound } ) => bound && dropped.has( bound.ref )
				? [ unproven( url, control, `evidence (${ bound.bytes } bytes) left out to keep interaction-states.json within the ${ maxFileBytes }-byte per-file limit` ) ] : [] );
			return { content, diagnostics };
		}
		for ( const bound of shipped.sort( ( a, b ) => b.bytes - a.bytes || ( a.ref < b.ref ? -1 : 1 ) ) ) {
			if ( excess <= 0 ) break;
			dropped.add( bound.ref );
			excess -= bound.bytes;
		}
	}
}
