/** Root-class contracts come from the resize ladder, plus a bounded fresh
 * desktop load at 768px for runtimes not yet covered. Load-only classes need
 * a matching root selector and a repeat observation; other load widths are
 * only probed to bound a class already seen at 768px.
 */
import type { Page } from 'playwright';
import { setTimeout as delay } from 'node:timers/promises';
import * as cheerio from 'cheerio';
import postcss from 'postcss';
import selectorParser from 'postcss-selector-parser';
import { parseSelectorList, projectStylesheet } from '../css-scope.js';
import { resolveDocumentReferences } from '../document-resource-base.js';
import { DEFAULT_SWEEP_WIDTHS } from './fluid-capture.js';
import { withRootClassesRestored } from './page-helpers.js';
import { externalScriptSources, inlineRuntimeHash } from './device-mode.js';
import { nextLoadWidth } from './load-geometry-decisions.js';
import { orElse } from '../failure-class.js';
import { SETTLE_WINDOWS } from './settle-windows.js';

const TABLET_WIDTH = 768;
const FRUITLESS_LOAD_LIMIT = 3;
const BOUNDARY_LOAD_LIMIT = 6;

// Reuse the fluid ladder's tablet/desktop probes; never pay for its dense
// transition refinement when observing class sets alone.
const ROOT_CLASS_WIDTHS = DEFAULT_SWEEP_WIDTHS.filter( width => [ 768, 1024, 1280 ].includes( width ) );

export interface RootClassSample {
	width: number;
	html: string[];
	body: string[];
}
export interface RootClassContract {
	root: 'html' | 'body';
	class: string;
	minWidth: number;
	maxWidth: number;
	/** Observations, not an assertion of an exact source breakpoint. */
	evidence: RootClassSample[];
}

/** Only bounded, contiguous runs absent at the capture width are projected.
 * A transition is placed at the next observed width, never extrapolated past
 * the sampled desktop domain. Disjoint runs may be stateful, so stay unknown.
 */
export function rootClassContracts( samples: RootClassSample[] ): RootClassContract[] {
	const sorted = [ ...samples ].sort( ( a, b ) => a.width - b.width );
	if ( sorted.length < 2 ) return [];
	const contracts: RootClassContract[] = [];
	for ( const root of [ 'html', 'body' ] as const ) {
		const names = new Set( sorted.flatMap( sample => sample[ root ] ) );
		for ( const name of names ) {
			if ( sorted.at( -1 )![ root ].includes( name ) ) continue;
			const indices = sorted.flatMap( ( sample, index ) => sample[ root ].includes( name ) ? [ index ] : [] );
			const first = indices[ 0 ], last = indices.at( -1 );
			if ( first === undefined || last === undefined || last - first + 1 !== indices.length ) continue;
			contracts.push( { root, class: name, minWidth: sorted[ first ]!.width, maxWidth: sorted[ last + 1 ]!.width - 1, evidence: sorted } );
		}
	}
	return contracts;
}

/** Root classes the source document declares. These are authored per-route
 * identity (for example a page or collection id), not runtime width state.
 */
export function declaredRootClasses( html: string ): { html: string[]; body: string[] } {
	const $ = cheerio.load( html );
	const classes = ( selector: string ) => ( $( selector ).first().attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean );
	return { html: classes( 'html' ), body: classes( 'body' ) };
}

/** Capture-scoped proof cache. Exact script sets (not subset coverage), the
 * same inline runtime shape and the same runtime-added root classes at the
 * capture width are required; inherited results never seed proofs.
 *
 * Classes the source document declares are excluded from the key and from
 * reused contracts' ownership: they are per-route authored identity that the
 * shared runtime does not toggle. Classes the runtime added must still match.
 */
export class RootClassEvidence {
	private readonly entries = new Map<string, { url: string; contracts: RootClassContract[] }>();
	private readonly pending = new Map<string, Promise<{ contracts: RootClassContract[] }>>();
	private fruitless = 0;
	/** Load-only classes proven so far, and the check they are waiting on: one at a time, so each route builds on the last. */
	private loadOnly: RootClassContract[] = [];
	private checking: Promise<unknown> = Promise.resolve();

	async contracts( url: string, html: string, initial: RootClassSample, sample: () => Promise<RootClassSample[] | undefined>, fresh?: ( samples: RootClassSample[], known: readonly RootClassContract[] ) => Promise<RootClassContract[]> ): Promise<{ contracts: RootClassContract[]; inheritedFrom?: string }> {
		const sets = ( observation: RootClassSample ) => ( {
			width: observation.width,
			html: [ ...new Set( observation.html ) ].sort(),
			body: [ ...new Set( observation.body ) ].sort(),
		} );
		const declared = declaredRootClasses( html );
		const runtimeAdded = ( observation: RootClassSample ) => {
			const observed = sets( observation );
			return {
				width: observed.width,
				html: observed.html.filter( name => ! declared.html.includes( name ) ),
				body: observed.body.filter( name => ! declared.body.includes( name ) ),
			};
		};
		const key = JSON.stringify( [ externalScriptSources( html, url ), inlineRuntimeHash( html, url ), runtimeAdded( initial ) ] );
		while ( this.pending.has( key ) ) await this.pending.get( key )?.catch( orElse( undefined ) );
		const covered = this.entries.get( key );
		if ( covered ) return { contracts: covered.contracts, inheritedFrom: covered.url };
		const measure = async () => {
			const samples = await sample();
			if ( ! samples ) return { contracts: [] };
			const contracts = rootClassContracts( samples );
			// Only authored classes that keep one state at every width (a script may
			// drop one everywhere) and an agreeing capture-width reading can prove
			// anything about another route.
			const declaredStable = samples.every( observation => ( [ 'html', 'body' ] as const ).every( root => declared[ root ].every( name => observation[ root ].includes( name ) === samples[ 0 ][ root ].includes( name ) ) ) );
			if ( declaredStable && samples.some( observation => JSON.stringify( sets( observation ) ) === JSON.stringify( sets( initial ) ) ) ) {
				if ( fresh && samples.some( observation => observation.width === TABLET_WIDTH && observation.width < initial.width ) ) {
					const check = this.checking.then( async () => {
						if ( ! this.loadOnly.length && this.fruitless >= FRUITLESS_LOAD_LIMIT ) return;
						const loaded = await fresh( samples, this.loadOnly );
						if ( ! loaded.length ) this.fruitless++;
						contracts.push( ...loaded );
						this.loadOnly.push( ...loaded.filter( contract => ! this.loadOnly.includes( contract ) ) );
					} );
					this.checking = check.catch( orElse( undefined ) );
					await check;
				}
				this.entries.set( key, { url, contracts } );
			}
			return { contracts };
		};
		const measured = measure();
		this.pending.set( key, measured );
		try { return await measured; }
		finally { this.pending.delete( key ); }
	}
}

/** Observe sets, not class attribute order. A debounce may leave the old set
 * unchanged for several frames, so require `rootClassQuietMs` of quiet, not just two frames.
 * Node owns the deadline and sleeps: source timers must not control the bound.
 */
async function stableRootClasses( page: Page ): Promise<RootClassSample | undefined> {
	// Allow resize work and recurring ~200ms long tasks to leave a 500ms
	// quiet window. Each observation is bounded; resizes must finish before
	// continuing and remain subject to the route's existing deadline.
	const deadline = Date.now() + 3000;
	let previous = '';
	let quietSince = Date.now();
	while ( Date.now() < deadline ) {
		// A background/throttled page may not produce a frame. Do not let it
		// hold capture indefinitely; no frame means no proven observation.
		const controller = new AbortController();
		const sample = await Promise.race( [
			page.evaluate( () => new Promise<RootClassSample>( resolve => requestAnimationFrame( () => resolve( {
				width: innerWidth, html: [ ...document.documentElement.classList ].sort(), body: [ ...document.body.classList ].sort(),
			} ) ) ) ),
			delay( Math.max( 0, deadline - Date.now() ), undefined, { signal: controller.signal } ).then( () => undefined ),
		] ).finally( () => controller.abort() );
		if ( ! sample || Date.now() >= deadline ) return undefined;
		const signature = JSON.stringify( sample );
		if ( signature !== previous ) {
			previous = signature;
			quietSince = Date.now();
		} else if ( Date.now() - quietSince >= SETTLE_WINDOWS.rootClassQuietMs ) {
			return sample;
		}
		await delay( Math.min( 50, Math.max( 0, deadline - Date.now() ) ) );
	}
	return undefined;
}

/** Four resizes at most, no navigation, including restoration. An unstable
 * width (including restoration) invalidates the entire ladder: dropping just
 * that sample would invent a range across an unproven gap.
 */
export async function sampleRootClasses( page: Page, widths: readonly number[] = ROOT_CLASS_WIDTHS, onUnproven?: ( reason: string ) => void ): Promise<RootClassContract[]> {
	return rootClassContracts( await sampleRootClassLadder( page, widths, onUnproven ) ?? [] );
}

/** Undefined distinguishes an unproven ladder from a proven empty verdict. */
export async function sampleRootClassLadder( page: Page, widths: readonly number[] = ROOT_CLASS_WIDTHS, onUnproven?: ( reason: string ) => void ): Promise<RootClassSample[] | undefined> {
	return withRootClassesRestored( page, () => sampleLadder( page, widths, onUnproven ) );
}

async function sampleLadder( page: Page, widths: readonly number[], onUnproven?: ( reason: string ) => void ): Promise<RootClassSample[] | undefined> {
	const original = page.viewportSize();
	if ( ! original ) {
		onUnproven?.( 'root class source probe unproven: no viewport' );
		return undefined;
	}
	const samples: RootClassSample[] = [];
	let proven = true;
	const resize = async ( width: number ) => {
		const started = Date.now();
		// Never race a viewport mutation: a late completion could otherwise
		// resize the page underneath restoration or a later capture step.
		// Real failures still propagate; only a slow successful resize degrades.
		await page.setViewportSize( { ...original, width } );
		if ( Date.now() - started >= 1500 ) {
			proven = false;
			onUnproven?.( `root class source probe unproven at ${ width }px: viewport resize exceeded 1500ms` );
		}
	};
	const sample = async () => {
		const observation = await stableRootClasses( page );
		if ( observation ) samples.push( observation );
		else {
			proven = false;
			onUnproven?.( `root class source probe unproven at ${ page.viewportSize()?.width }px: no stable observation before deadline` );
		}
	};
	try {
		await sample();
		for ( const width of [ ...new Set( widths ) ].filter( width => width >= 768 && width < original.width ).sort( ( a, b ) => a - b ).slice( 0, 3 ) ) {
			if ( ! proven ) break;
			await resize( width );
			if ( proven ) await sample();
		}
	} finally {
		await resize( original.width );
		const restored = await stableRootClasses( page );
		if ( ! restored ) {
			proven = false;
			onUnproven?.( `root class source probe unproven restoring ${ original.width }px: no stable observation before deadline` );
		} else if ( proven && JSON.stringify( restored ) !== JSON.stringify( samples[ 0 ] ) ) {
			proven = false;
			onUnproven?.( `root class source probe unproven restoring ${ original.width }px: root classes did not return to the capture-width set` );
		}
	}
	return proven ? samples : undefined;
}

/** Narrow a load-only class to its first and last observed present widths.
 * One another route already proved (`known`) needs only one sighting here. */
export async function sampleLoadRootClasses( ladder: RootClassSample[], known: readonly RootClassContract[], open: ( width: number ) => Promise<Page>, release: () => Promise<void>, boundaries: ( page: Page ) => Promise<number[]>, styles: () => string[] ): Promise<RootClassContract[]> {
	const resized = ladder.find( sample => sample.width === TABLET_WIDTH );
	const wide = ladder[ 0 ];
	if ( ! resized || ! wide || wide.width <= resized.width ) return [];
	// Only a class a stylesheet names is carried; without one the page never saw,
	// a fresh load has nothing to find.
	const seen = new Set( ladder.flatMap( observation => [ ...observation.html, ...observation.body ] ) );
	const sheets = styles();
	if ( ! sheets.some( css => [ ...css.matchAll( /\.(-?[_a-z][\w-]*)/gi ) ].some( ( [ , name ] ) => ! seen.has( name ) ) ) ) return [];
	let switches: number[] = [];
	const sample = async ( width: number, first = false ) => {
		try {
			const page = await open( width );
			const observed = await stableRootClasses( page );
			if ( first && observed?.width === width ) switches = await boundaries( page );
			return observed?.width === width ? observed : undefined;
		} finally {
			await release();
		}
	};
	const tablet = await sample( resized.width, true );
	if ( ! tablet ) return [];
	const candidates = ( [ 'html', 'body' ] as const ).flatMap( root => tablet[ root ]
		.filter( name => ladder.every( observation => ! observation[ root ].includes( name ) ) )
		.map( name => ( { root, class: name, minWidth: tablet.width, maxWidth: tablet.width, evidence: [ tablet ] } ) ) );
	if ( ! candidates.length ) return [];
	const named = candidates.filter( contract => sheets.some( css => css.includes( contract.class ) && projectContractCss( css, [ contract ], true ) ) );
	const proven = known.filter( contract => named.some( candidate => candidate.root === contract.root && candidate.class === contract.class ) );
	const unproven = named.filter( candidate => ! proven.some( contract => candidate.root === contract.root && candidate.class === contract.class ) );
	if ( ! unproven.length ) return proven;
	const repeated = await sample( tablet.width );
	if ( ! repeated ) return proven;
	const confirmed = unproven.filter( contract => repeated[ contract.root ].includes( contract.class ) );
	if ( ! confirmed.length ) return proven;
	const lower = await sample( 640 );
	const observations = [ ...( lower ? [ lower ] : [] ), tablet, wide ];
	for ( let count = 0; count < BOUNDARY_LOAD_LIMIT; count++ ) {
		const width = nextLoadWidth( confirmed.map( contract => ( { samples: observations.map( observation => ( {
			width: observation.width, value: observation[ contract.root ].includes( contract.class ) ? 'present' : '',
		} ) ) } ) ), switches );
		if ( width === undefined ) break;
		const observation = await sample( width );
		if ( ! observation ) break;
		observations.push( observation );
		observations.sort( ( a, b ) => a.width - b.width );
	}
	return [ ...proven, ...rootClassContracts( observations ).filter( contract => confirmed.some( candidate => candidate.root === contract.root && candidate.class === contract.class ) ).map( contract => ( {
		...contract,
		maxWidth: observations.filter( observation => observation[ contract.root ].includes( contract.class ) ).at( -1 )!.width,
	} ) ) ];
}

/** Keep rules in cascade position and inside their authored at-rule context.
 * Root aliases are ordinary selectors: subsequent rootCss/scopeCss projection
 * can carry them onto either real roots or responsive document wrappers.
 */
export function projectRootClassContracts( html: string, contracts: RootClassContract[], linkedSheet: ( href: string ) => { css: string; url: string } | undefined = () => undefined ): string {
	if ( ! contracts.length ) return html;
	const $ = cheerio.load( html );
	$( 'html' ).attr( 'data-blocks-engine-capture-root-class-contracts', JSON.stringify( contracts ) );
	// Project authored inline styles in place before adding linked-sheet aliases.
	$( 'style' ).each( ( _, element ) => {
		const css = projectContractCss( $( element ).text(), contracts );
		if ( css !== undefined ) $( element ).text( css );
	} );
	$( 'link[rel~="stylesheet"]:not([rel~="alternate"]):not([disabled])' ).each( ( _, element ) => {
		const link = $( element );
		const sheet = linkedSheet( link.attr( 'href' ) ?? '' );
		if ( ! sheet || ! contracts.some( contract => sheet.css.includes( contract.class ) ) ) return;
		// Keep the shared sheet identity; only aliases follow its cascade slot.
		const css = projectContractCss( sheet.css, contracts, true );
		if ( ! css ) return;
		const source = cheerio.load( '<style></style>' );
		source( 'style' ).text( css );
		const resolved = cheerio.load( resolveDocumentReferences( source.html(), sheet.url, sheet.url ) );
		const style = $( '<style>' ).text( resolved( 'style' ).text() );
		const media = link.attr( 'media' );
		if ( media !== undefined ) style.attr( 'media', media );
		link.after( style );
	} );
	return $.html();
}

/** Linked sheets emit only aliases, with their original ancestor context. */
function projectContractCss( css: string, contracts: RootClassContract[], aliasesOnly = false ): string | undefined {
		return projectStylesheet( () => {
			const sheet = postcss.parse( css );
			const projected = postcss.root();
			const rules: postcss.Rule[] = [];
			sheet.walkRules( rule => { rules.push( rule ); } );
			for ( const rule of rules ) {
				if ( ! parseSelectorList( rule.selector ) ) continue;
				if ( rule.parent?.type === 'atrule' && /keyframes$/i.test( rule.parent.name ) ) continue;
				for ( const contract of contracts ) {
					const selectors: string[] = [];
					selectorParser( list => {
						list.each( selector => {
							let matched = false;
							// Only the leading root compound is evidence-backed. Never
							// rewrite an identically named class on a descendant.
							const boundary = selector.nodes.findIndex( candidate => candidate.type === 'combinator' );
							const compound = selector.nodes.slice( 0, boundary < 0 ? undefined : boundary );
							for ( const node of [ ...compound ] ) {
								if ( node.type === 'combinator' ) break;
								if ( node.type !== 'class' || node.value !== contract.class ) continue;
								const tag = compound.find( candidate => candidate.type === 'tag' );
								if ( tag && tag.value !== contract.root ) continue;
								if ( compound.some( candidate => candidate.type === 'class' && candidate.value !== contract.class && ! contract.evidence.some( sample => sample[ contract.root ].includes( candidate.value ) ) ) ) continue;
								const alias = selectorParser().astSync( `:is(*,${ node.toString() })` ).first.first!;
								node.replaceWith( alias );
								if ( ! tag ) selector.prepend( selectorParser.tag( { value: contract.root } ) );
								matched = true;
							}
							if ( matched ) selectors.push( selector.toString() );
						} );
					} ).processSync( rule.selector );
					if ( ! selectors.length ) continue;
					const media = postcss.atRule( { name: 'media', params: `(min-width:${ contract.minWidth }px) and (max-width:${ contract.maxWidth }px)` } );
					media.append( rule.clone( { selector: selectors.join( ',' ) } ) );
					if ( aliasesOnly ) {
						let contextual: postcss.ChildNode = media;
						for ( let parent = rule.parent; parent && parent.type !== 'root'; parent = parent.parent ) {
							const wrapper = parent.clone( { nodes: [] } );
							wrapper.append( contextual );
							contextual = wrapper as postcss.ChildNode;
						}
						projected.append( contextual );
					} else {
						rule.after( media );
					}
				}
			}
			return ( aliasesOnly ? projected : sheet ).toString();
		} );
}
