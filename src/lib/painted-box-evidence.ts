/**
 * Measured paint from a capture's box tree, for export's markup heuristics.
 *
 * Export guesses at runtime scaffolding from markup alone: `renderedHtml`
 * prunes empty boxes by their names and inline styles. A name is weak
 * evidence. A builder's background layer (`#bgLayers_SITE_FOOTER`) names the
 * footer it paints and holds no content, yet it is the footer's colour band.
 * The box tree is what the browser measured on the exact bytes being
 * exported, so a node it observed as a visible box with its own paint was on
 * screen, and no name-based guess removes it (#2505).
 *
 * Evidence binds only when the sidecar names the document and hashes its
 * exact bytes. Without bound evidence nothing is measured and the
 * heuristics decide alone. The sidecar is read lazily, on the first question,
 * so a document with no prune candidate never parses its box tree.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { BOX_TREE_SCHEMA } from './diagnostics/schemas.js';
import { boxTreePath, type BoxTree } from './screenshot/box-tree.js';
import { paintsBox } from './screenshot/serialize-document-decisions.js';

/** Whether the capture measured this node id as a visible, painted box. */
export type PaintedNodes = ( nodeId: string ) => boolean;

type Observation = BoxTree['nodes'][string]['viewports'][string];

/** A computed `border-*` / `outline` shorthand: width, style, colour. */
function shorthand( value: string | undefined ): { width: string; style: string } {
	const [ width = '0px', style = 'none' ] = ( value ?? '' ).trim().split( /\s+/ );
	return { width, style };
}

/** One viewport's observation: a box with area that is shown and paints itself. */
export function measuresPaint( observation: Observation ): boolean {
	const { border_box: box, used_styles: style } = observation;
	if ( ! ( box.width > 0 && box.height > 0 ) ) return false;
	if ( style.display === 'none' || ( style.visibility !== undefined && style.visibility !== 'visible' ) ) return false;
	if ( style.opacity !== undefined && ! ( parseFloat( style.opacity ) > 0 ) ) return false;
	const outline = shorthand( style.outline );
	return paintsBox( {
		backgroundImage: style[ 'background-image' ] ?? 'none',
		backgroundColor: style[ 'background-color' ] ?? 'transparent',
		borderTopWidth: shorthand( style[ 'border-top' ] ).width,
		borderRightWidth: shorthand( style[ 'border-right' ] ).width,
		borderBottomWidth: shorthand( style[ 'border-bottom' ] ).width,
		borderLeftWidth: shorthand( style[ 'border-left' ] ).width,
		outlineStyle: outline.style,
		outlineWidth: outline.width,
		boxShadow: style[ 'box-shadow' ] ?? 'none',
	} );
}

/** Node ids painted at any viewport the box tree observed. */
export function paintedNodeIds( tree: Pick< BoxTree, 'nodes' > ): Set< string > {
	const painted = new Set< string >();
	for ( const [ id, node ] of Object.entries( tree.nodes ) ) {
		if ( Object.values( node.viewports ).some( measuresPaint ) ) painted.add( id );
	}
	return painted;
}

/** The painted node ids bound to one captured document, or none when its box tree does not bind. */
function readPaintedNodeIds( outputDir: string, sourcePath: string, htmlPath: string ): Set< string > {
	const path = boxTreePath( outputDir, sourcePath );
	if ( ! existsSync( path ) || ! existsSync( htmlPath ) ) return new Set();
	try {
		const tree = JSON.parse( readFileSync( path, 'utf8' ) ) as BoxTree;
		if ( tree.schema !== BOX_TREE_SCHEMA || tree.source_path !== sourcePath || ! tree.nodes ) return new Set();
		if ( tree.source_hash !== createHash( 'sha256' ).update( readFileSync( htmlPath ) ).digest( 'hex' ) ) return new Set();
		return paintedNodeIds( tree );
	} catch {
		// An unreadable sidecar is absent evidence, not a failed export.
		return new Set();
	}
}

/** Lazy measured-paint lookup for the captured document at `htmlPath`, inside `outputDir`. */
export function capturedPaintedNodes( outputDir: string, htmlPath: string ): PaintedNodes {
	const sourcePath = relative( outputDir, htmlPath ).split( '\\' ).join( '/' );
	let painted: Set< string > | undefined;
	return ( nodeId ) => ( painted ??= readPaintedNodeIds( outputDir, sourcePath, htmlPath ) ).has( nodeId );
}
