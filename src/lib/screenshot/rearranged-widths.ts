/**
 * Box-tree widths the live page could not give, observed on the saved document.
 *
 * A page script may move elements when the viewport is resized. The live DOM at
 * that width is then no longer the saved document, so `captureBoxTree` leaves
 * the width out. The saved document is what is published, and it does have
 * boxes there: this stage loads it offline at that width (`saved-document.ts`)
 * and records them, with its rule matches, by the live capture's own collector.
 *
 * Evidence only, and proven first: the offline document must reproduce the live
 * observation at the capture's own width exactly: every box, painted style,
 * pseudo and rule match. A document that depends on its scripts, on a resource capture
 * does not hold, or on anything else offline rendering lacks fails that check
 * and keeps the widths the live page gave. Every measured width must also
 * contain the same retained node IDs as the live sidecar.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Browser } from 'playwright';
import { withTimeout } from '../concurrency.js';
import { orElse } from '../failure-class.js';
import { DERIVED_MEASUREMENT_LIMITS as LIMITS } from '../template-grouping/decisions.js';
import { boxTreeIdMismatch, boxTreePath, describeBoxTreeMismatch, writeBoxTree, type BoxTree } from './box-tree.js';
import type { ManifestEntry } from './manifest-queue.js';
import { addRuleMatchViewport, ruleMatchViewport } from './rule-matches.js';
import { savedDocuments, type SavedDocument } from './saved-document.js';

type Observed = Pick< BoxTree, 'nodes' | 'rule_matches' >;
type Observation = BoxTree[ 'nodes' ][ string ][ 'viewports' ][ string ];

/** An outline of style `none` paints nothing, whatever width focus or a script left it. */
const paintedStyles = ( styles: Record< string, string > ): Record< string, string > =>
	/(?:^|\s)none(?:\s|$)/.test( ( styles.outline ?? '' ).replace( /\(.*\)/, '()' ) ) ? { ...styles, outline: 'none' } : styles;
const painted = ( observation: Observation | undefined ) => observation && {
	...observation, used_styles: paintedStyles( observation.used_styles ),
	...( observation.pseudo ? { pseudo: Object.fromEntries( Object.entries( observation.pseudo ).map( ( [ side, pseudo ] ) => [ side, { ...pseudo, used_styles: paintedStyles( pseudo.used_styles ) } ] ) ) } : {} ),
};

/** Whether two trees hold the same observation at one viewport. */
function sameObservation( live: Observed, offline: Observed, name: string ): boolean {
	const ids = Object.keys( live.nodes );
	const rules = ( tree: Observed ) => tree.rule_matches && ruleMatchViewport( tree.rule_matches, name )?.rules;
	return ids.every( id => isDeepStrictEqual( live.nodes[ id ]!.children, offline.nodes[ id ]!.children )
		&& isDeepStrictEqual( painted( live.nodes[ id ]!.viewports[ name ] ), painted( offline.nodes[ id ]!.viewports[ name ] ) ) )
		&& ( ! live.rule_matches || isDeepStrictEqual( rules( live ), rules( offline ) ) );
}

export async function measureRearrangedWidths( input: {
	outputDir: string;
	/** Epoch ms after which nothing starts; the capture deadline. */
	deadline?: number;
	launch?: () => Promise< Browser >;
} ): Promise< { measured: string[]; unmeasured: Array< { path: string; reason: string } > } > {
	const outputDir = resolve( input.outputDir );
	const result: Awaited< ReturnType< typeof measureRearrangedWidths > > = { measured: [], unmeasured: [] };
	const manifestPath = join( outputDir, 'screenshots', 'manifest.json' );
	if ( ! existsSync( manifestPath ) ) return result;
	const { entries } = JSON.parse( readFileSync( manifestPath, 'utf8' ) ) as { entries: Record< string, ManifestEntry > };
	const pending = Object.entries( entries ).flatMap( ( [ url, entry ] ) => ( [ 'desktop', 'mobile' ] as const ).flatMap( profile => {
		const path = profile === 'desktop' ? entry.html : entry.mobileHtml;
		const recorded = entry.profiles?.[ profile ];
		const sidecar = path && boxTreePath( outputDir, path );
		// Sidecars run to megabytes: parse only one that names a rearranged width.
		if ( ! path || ! recorded || ! sidecar || ! existsSync( sidecar ) || ! readFileSync( sidecar, 'utf8' ).includes( '"rearranged_viewports":' ) ) return [];
		return [ { url: entry.documents?.[ profile ]?.url ?? url, profile, path, sidecar, device: { ...recorded.browserProfile, deviceScaleFactor: recorded.deviceScaleFactor } } ];
	} ) );
	if ( ! pending.length ) return result;

	const deadline = Math.min( input.deadline ?? Infinity, Date.now() + LIMITS.budgetMs );
	let bytes = 0;
	const measure = async ( browser: Browser, { url, profile, path, sidecar, device }: typeof pending[ number ] ): Promise< Parameters< typeof writeBoxTree >[ 2 ] > => {
		const { rearranged_viewports: rearranged = {}, ...live } = JSON.parse( readFileSync( sidecar, 'utf8' ) ) as BoxTree;
		const html = readFileSync( join( outputDir, path ), 'utf8' );
		const own = live.viewports[ profile ];
		if ( ! own ) throw new Error( `no live observation at ${ profile }` ); // failure-class: operational
		const observe = async ( name: string, viewport: SavedDocument[ 'viewport' ] ) => {
			const observed = await documents.observe( browser, { url, html, name, viewport, exact: true, ...device } );
			const mismatch = boxTreeIdMismatch( live.nodes, observed.nodes );
			if ( mismatch ) throw new Error( `${ name }: ${ describeBoxTreeMismatch( mismatch ) }` ); // failure-class: operational
			return observed;
		};
		if ( ! sameObservation( live, await observe( profile, own ), profile ) ) throw new Error( `saved document does not reproduce the live page at ${ profile }` ); // failure-class: operational
		const tree: Omit< BoxTree, 'source_path' | 'source_hash' | 'scriptless_source_hash' > = { ...live, viewports: { ...live.viewports } };
		for ( const [ name, viewport ] of Object.entries( rearranged ) ) {
			const observed = await observe( name, viewport );
			const rules = observed.rule_matches && ruleMatchViewport( observed.rule_matches, name );
			// A width without its matches would cost the other widths their table.
			if ( tree.rule_matches && ! rules ) throw new Error( `rule matches unread at ${ name }` ); // failure-class: operational
			if ( tree.rule_matches ) tree.rule_matches = addRuleMatchViewport( tree.rule_matches, name, rules! );
			tree.viewports[ name ] = viewport;
			tree.nodes = Object.fromEntries( Object.entries( tree.nodes ).map( ( [ id, node ] ) => [ id, { ...node, viewports: { ...node.viewports, [ name ]: observed.nodes[ id ]!.viewports[ name ]! } } ] ) );
		}
		return tree;
	};

	const documents = savedDocuments( outputDir, LIMITS.pageMs );
	const launch = input.launch ?? ( async () => ( await import( '../browser-kit/browser-kit.js' ) ).connectBrowser( {} ) );
	let browser: Browser | undefined;
	try {
		if ( Date.now() < deadline ) browser = await withTimeout( launch(), deadline - Date.now(), 'measurement browser launch', late => { void late.close().catch( orElse( undefined ) ); } );
		for ( const document of pending ) {
			try {
				if ( ! browser || Date.now() >= deadline ) throw new Error( 'measurement time spent' ); // failure-class: operational
				if ( bytes >= LIMITS.maxBytes ) throw new Error( 'box-tree bytes spent' ); // failure-class: operational
				const tree = await withTimeout( measure( browser, document ), Math.min( LIMITS.pageMs, deadline - Date.now() ), 'rearranged width measurement' );
				const before = statSync( document.sidecar ).size;
				writeBoxTree( outputDir, join( outputDir, document.path ), tree );
				bytes += statSync( document.sidecar ).size - before;
				result.measured.push( document.path );
			} catch ( error ) {
				result.unmeasured.push( { path: document.path, reason: ( error instanceof Error ? error.message : String( error ) ).split( '\n' )[ 0 ]! } );
			}
		}
	} finally {
		if ( browser ) await withTimeout( browser.close(), 10_000, 'measurement browser close' ).catch( orElse( undefined ) );
	}
	return result;
}
