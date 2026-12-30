/**
 * Box-tree evidence of a panel an interaction opened. `snapshotDialog` records
 * it with the page recorder (`observeBoxTree`) in the task that takes the
 * panel's markup; the page and the markup carry no ids. Nodes are numbered by
 * document order (`n0`, `n1`, ...) and stay so until export, which binds them to
 * the exported markup (`export-state-box-trees.ts`).
 *
 * Each viewport's observation moves out of the report, when a pass promotes it,
 * into a content-addressed `interaction-box-tree/<sha256>.json` in the capture
 * root. Reused chrome therefore stores one file, and the report holds a
 * reference that report rewrites and merges leave alone.
 *
 * Evidence is optional: a failure becomes an `unproven` reason, which export
 * reports as `interaction_box_tree_unproven`, and never fails the capture.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withoutCaptureAttributes } from '../interaction-projection.js';
import { describeBoxTreeMismatch, type BoxTree, type BoxTreeObservation } from './box-tree.js';
import type { CapturedDialogInteraction, InteractionStatesReport } from './interaction-capture.js';

/** Largest panel observed: every node carries its full used-style set out of the page. */
export const MAX_PANEL_BOX_NODES = 5_000;

type Styles = Record< string, string >;
type Observation = BoxTree[ 'nodes' ][ string ][ 'viewports' ][ string ];
type Pseudo = NonNullable< Observation[ 'pseudo' ] >;
type Compact< T > = Omit< T, 'used_styles' > & { used_styles: number };

/** One viewport's observation, in document order; each distinct used-style set is stored once. */
export interface PanelObservation {
	styles: Styles[];
	nodes: Array< { tag: string; children: number[]; box: Compact< Omit< Observation, 'pseudo' > > & { pseudo?: { [ side in keyof Pseudo ]: Compact< NonNullable< Pseudo[ side ] > > } } } >;
}

export interface PanelBoxTree {
	/** Recorded by the running pass and not yet stored. */
	observed?: { width: number; height: number; panel: PanelObservation };
	/** Stored observations by viewport name; `ref` is the SHA-256 of the file. */
	viewports?: Record< string, { width: number; height: number; ref: string } >;
	/** Why evidence is missing, wholly or at one viewport. */
	unproven?: string[];
}

/** What the page returned for a panel, as evidence. */
export function panelBoxTree( boxes: { tags: string[]; nodes: BoxTreeObservation } | { error: string }, size: { width: number; height: number } | null ): PanelBoxTree {
	if ( 'error' in boxes ) return { unproven: [ boxes.error ] };
	if ( 'mismatch' in boxes.nodes ) return { unproven: [ describeBoxTreeMismatch( boxes.nodes.mismatch ) ] };
	if ( ! size ) return { unproven: [ 'the page has no fixed viewport' ] };
	const styles: Styles[] = [];
	const indexes = new Map< string, number >();
	const intern = < T extends { used_styles: Styles } >( { used_styles, ...rest }: T ) => {
		const key = JSON.stringify( used_styles );
		if ( ! indexes.has( key ) ) indexes.set( key, styles.push( used_styles ) - 1 );
		return { ...rest, used_styles: indexes.get( key )! };
	};
	const { nodes } = boxes.nodes;
	return { observed: { width: size.width, height: size.height, panel: {
		styles: styles,
		nodes: boxes.tags.map( ( tag, index ) => {
			const { children, viewports } = nodes[ `n${ index }` ]!;
			const { pseudo, ...box } = viewports.capture!;
			return { tag, children: children.map( child => Number( child.slice( 1 ) ) ), box: { ...intern( box ), ...( pseudo ? { pseudo: {
				...( pseudo.before ? { before: intern( pseudo.before ) } : {} ), ...( pseudo.after ? { after: intern( pseudo.after ) } : {} ),
			} } : {} ) } };
		} ),
	} } };
}

/** The recorder's shape of one compact node. */
export function expandPanelNode( { styles }: PanelObservation, { pseudo, ...box }: PanelObservation[ 'nodes' ][ number ][ 'box' ] ): Observation {
	const expand = < T extends { used_styles: number } >( value: T ) => ( { ...value, used_styles: styles[ value.used_styles ]! } );
	return { ...expand( box ), ...( pseudo ? { pseudo: {
		...( pseudo.before ? { before: expand( pseudo.before ) } : {} ), ...( pseudo.after ? { after: expand( pseudo.after ) } : {} ),
	} } : {} ) };
}

const observationPath = ( captureRoot: string, ref: string ) => join( captureRoot, 'interaction-box-tree', `${ ref }.json` );

export function readPanelObservation( captureRoot: string, ref: string ): PanelObservation | undefined {
	if ( ! /^[0-9a-f]{64}$/.test( ref ) ) return undefined;
	try {
		return JSON.parse( readFileSync( observationPath( captureRoot, ref ), 'utf8' ) ) as PanelObservation;
	} catch {
		return undefined;
	}
}

interface Panel { control: string; html: string; owner: { boxTree?: PanelBoxTree } }

/** Every panel of a report that can carry evidence, with the control that opened it. */
function reportPanels( report: InteractionStatesReport ): Panel[] {
	const opened = ( state: CapturedDialogInteraction | undefined ): Panel[] => state?.dialog ? [ {
		control: JSON.stringify( [ state.kind ?? 'dialog', state.trigger.id ?? '', ( state.trigger.label ?? '' ).replace( /\s+/g, ' ' ).trim().toLowerCase() ] ),
		html: state.dialog.html, owner: state.dialog,
	} ] : [];
	return [
		...report.states.flatMap( opened ),
		...( report.components ?? [] ).flatMap( component => component.states.flatMap( state => opened( state.evidence ) ) ),
		...( report.initialDialogs ?? [] ).map( ( { dialog } ) => ( { control: JSON.stringify( [ 'initial', dialog.id ?? dialog.selector ] ), html: dialog.html, owner: dialog } ) ),
	];
}

/** Move a pass's observations into the capture root, named by the profile whose size they were taken at. */
export function storePanelBoxTrees( captureRoot: string, report: InteractionStatesReport, profiles: ReadonlyArray< { id?: string; width: number; height: number } > ): void {
	for ( const { owner } of reportPanels( report ) ) {
		const observed = owner.boxTree?.observed;
		if ( ! observed ) continue;
		const { width, height, panel } = observed;
		const { observed: _observed, ...rest } = owner.boxTree!;
		const name = profiles.find( profile => profile.id && profile.width === width && profile.height === height )?.id ?? `${ width }x${ height }`;
		try {
			const content = JSON.stringify( panel );
			const ref = createHash( 'sha256' ).update( content ).digest( 'hex' );
			const path = observationPath( captureRoot, ref );
			if ( ! existsSync( path ) ) {
				mkdirSync( join( captureRoot, 'interaction-box-tree' ), { recursive: true } );
				writeFileSync( path, content );
			}
			owner.boxTree = { ...rest, viewports: { ...rest.viewports, [ name ]: { width, height, ref } } };
		} catch ( error ) {
			owner.boxTree = { ...rest, unproven: [ ...( rest.unproven ?? [] ), `${ name }: ${ error instanceof Error ? error.message : String( error ) }` ] };
		}
	}
}

/**
 * Give each panel of a merged report the observations other passes made of the
 * same control's panel at viewports it lacks. Only identical markup joins: an
 * observation never describes markup the merge did not keep.
 */
export function joinPanelBoxTrees( merged: InteractionStatesReport, passes: readonly InteractionStatesReport[] ): void {
	const sources = passes.flatMap( reportPanels ).filter( panel => panel.owner.boxTree?.viewports );
	if ( ! sources.length ) return;
	// Snapshot first: merged panels are often the same objects as the passes'.
	const observed = sources.map( ( { control, html, owner } ) => ( { control, html: withoutCaptureAttributes( html ), viewports: owner.boxTree!.viewports! } ) );
	for ( const { control, html, owner } of reportPanels( merged ) ) {
		if ( ! owner.boxTree ) continue;
		const markup = withoutCaptureAttributes( html );
		const viewports = { ...owner.boxTree.viewports };
		const unproven = new Set( owner.boxTree.unproven );
		const others = observed.filter( source => source.control === control );
		for ( const name of new Set( others.flatMap( source => Object.keys( source.viewports ) ) ) ) {
			if ( Object.hasOwn( viewports, name ) ) continue;
			const matching = others.filter( source => source.html === markup && Object.hasOwn( source.viewports, name ) ).map( source => source.viewports[ name ]! );
			if ( new Set( matching.map( viewport => viewport.ref ) ).size === 1 ) viewports[ name ] = matching[ 0 ]!;
			else unproven.add( matching.length ? `${ name }: several panels of this control share the markup` : `${ name }: the panel's markup differs from the retained state` );
		}
		owner.boxTree = { ...( Object.keys( viewports ).length ? { viewports } : {} ), ...( unproven.size ? { unproven: [ ...unproven ] } : {} ) };
	}
}
