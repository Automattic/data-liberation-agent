// src/lib/screenshot/fluid-runtime-sheets.ts
//
// Learn offsets a source runtime writes into its own <style> elements.
//
// Some runtimes do not write inline pixels: they regenerate a stylesheet keyed
// by element ids whenever the viewport changes (a columns repeater centring its
// items, for example). Serialization freezes that sheet at the capture width,
// so every other width inherits the capture width's offsets once the runtime is
// gone. A top-level rule whose declared pixel value changes across the sweep
// can only have been rewritten by a runtime, so the sweep itself is the
// ownership proof; the learned rules then ship beside the owning sheet and are
// scoped exactly like it.
//
import type { Page } from 'playwright';
import { followSamples, interpolateSamples, learnFluidModel, learnSegmentedFluidModel, segmentedCss, type FluidModelSegment, type GeometrySample } from './fluid-model.js';

/** Marks the learned sibling of a runtime-owned stylesheet. It is source-owned CSS, scoped per document. */
export const RUNTIME_SHEET_RULES_ATTRIBUTE = 'data-blocks-engine-capture-fluid-sheet-rules';
/** Marks a runtime sheet's pruned text; the attribute holds the capture-width text it replaces. */
export const RUNTIME_SHEET_PRUNED_ATTRIBUTE = 'data-blocks-engine-capture-fluid-sheet-pruned';
/** Offsets a runtime plausibly derives from viewport width; sizes stay with inline learning. */
const OFFSET_PROPERTIES = [ 'left', 'right', 'top', 'bottom', 'inset-inline-start', 'inset-inline-end', 'inset-block-start', 'inset-block-end' ];
/** Values a runtime writes to fit content to the authored design, not to place it. */
const FITTED_PROPERTIES = [ 'font-size' ];
const STATE_KEY = '__dlaFluidRuntimeSheets';
const TOLERANCE_PX = 2;

export interface RuntimeSheetRule {
	selector: string;
	property: string;
	css: string;
}

/**
 * Viewport-expressible segments for an offset, or null when it is constant or
 * genuinely unfittable. Holding unfitted samples keeps each observed regime at
 * the value it governed rather than the capture width's. A cropped image's
 * offset is negative and grows as the box narrows, so it allows any line.
 */
export function offsetSegments( samples: readonly GeometrySample[], allowSignedAffine = false ): FluidModelSegment[] | null {
	const whole = learnFluidModel( samples );
	if ( whole.kind === 'constant' || whole.kind === 'container' ) return null;
	if ( whole.kind !== 'breakpoint' ) return [ { model: followSamples( whole, samples ), minWidth: null, maxWidth: null } ];
	return learnSegmentedFluidModel( samples, { holdUnfitted: true, holdNarrowForBoundedAffine: true, allowSignedAffine } )?.segments ?? null;
}

/** One fitted declaration as a runtime wrote it at a sampled width; `authored` when the source's own rules give the same value. */
interface FittedValue { value: string; authored: boolean }

/** Remember every source stylesheet's text at the capture width, before any resize. */
export async function bindRuntimeSheets( page: Page ): Promise< void > {
	await page.evaluate( ( { key } ) => {
		const baselines = new Map< Element, string >();
		const styles = document.querySelectorAll( 'style' );
		for ( let index = 0; index < styles.length; index++ ) {
			const style = styles[ index ]!;
			if ( ! style.getAttributeNames().some( name => name.startsWith( 'data-blocks-engine-capture-' ) ) ) baselines.set( style, style.textContent ?? '' );
		}
		( window as unknown as Record< string, unknown > )[ key ] = { baselines, widths: [] as Array< Map< Element, Record< string, string[] > > >, fitted: [] as Array< Map< Element, Record< string, FittedValue[] > > >, captureWidth: innerWidth, shrunk: new Map< Element, Record< string, FittedValue[] > >() };
	}, { key: STATE_KEY } );
}

/** Record the offsets of every source stylesheet whose text differs from the capture width. */
/** Whether any source stylesheet was rewritten at a sampled width. */
export async function runtimeSheetsObserved( page: Page ): Promise< boolean > {
	return page.evaluate( ( { key } ) => {
		const state = ( window as unknown as Record< string, { widths: Array< Map< Element, unknown > > } | undefined > )[ key ];
		return state?.widths.some( width => width.size > 0 ) ?? false;
	}, { key: STATE_KEY } );
}

export async function observeRuntimeSheets( page: Page ): Promise< void > {
	await page.evaluate( ( { key, properties, fittedProperties } ) => {
		const state = ( window as unknown as Record< string, { baselines: Map< Element, string >; widths: Array< Map< Element, Record< string, string[] > > >; fitted: Array< Map< Element, Record< string, FittedValue[] > > >; captureWidth: number; shrunk: Map< Element, Record< string, FittedValue[] > > } | undefined > )[ key ];
		if ( ! state ) return;
		const fittedValues = ( style: HTMLStyleElement ) => {
			const values: Record< string, FittedValue[] > = {};
			for ( const rule of style.sheet?.cssRules ?? [] ) {
				if ( ! ( rule instanceof CSSStyleRule ) ) continue;
				for ( const property of fittedProperties ) {
					const value = rule.style.getPropertyValue( property );
					if ( ! value ) continue;
					let targets: Element[];
					try { targets = [ ...document.querySelectorAll( rule.selectorText ) ]; } catch { continue; }
					const text = rule.style.cssText;
					const before = targets.map( target => getComputedStyle( target ).getPropertyValue( property ) );
					rule.style.removeProperty( property );
					const authored = targets.every( ( target, at ) => getComputedStyle( target ).getPropertyValue( property ) === before[ at ] );
					rule.style.cssText = text;
					( values[ `${ rule.selectorText }\n${ property }` ] ??= [] ).push( { value, authored } );
				}
			}
			return values;
		};
		const fitted = new Map< Element, Record< string, FittedValue[] > >();
		const changed = new Map< Element, Record< string, string[] > >();
		for ( const [ style, baseline ] of state.baselines ) {
			if ( ! style.isConnected || style.textContent === baseline ) continue;
			const values: Record< string, string[] > = {};
			const rules = ( style as HTMLStyleElement ).sheet?.cssRules;
			for ( let index = 0; rules && index < rules.length; index++ ) {
				const rule = rules[ index ];
				if ( ! ( rule instanceof CSSStyleRule ) ) continue;
				for ( let property = 0; property < properties.length; property++ ) {
					const value = rule.style.getPropertyValue( properties[ property ]! ).trim();
					if ( ! value ) continue;
					const id = `${ rule.selectorText }\n${ properties[ property ] }`;
					( values[ id ] ??= [] ).push( value );
				}
			}
			changed.set( style, values );
			fitted.set( style, fittedValues( style as HTMLStyleElement ) );
		}
		state.widths.push( changed );
		state.fitted.push( fitted );
		// Back at the capture width with its capture-width text: what each
		// rewritten sheet's size is there follows from the width alone.
		if ( innerWidth === state.captureWidth ) {
			for ( const style of new Set( state.widths.flatMap( width => [ ...width.keys() ] ) ) ) {
				if ( style.isConnected && ! changed.has( style ) ) state.shrunk.set( style, fittedValues( style as HTMLStyleElement ) );
			}
		}
	}, { key: STATE_KEY, properties: OFFSET_PROPERTIES, fittedProperties: FITTED_PROPERTIES } );
}

/** Per volatile source sheet, its declared offsets at each sampled width (in sample order). */
type RecordedSheets = Array< { owner: number; values: Array< Record< string, string[] > | null > } >;

/** Read the recorded sweep. */
function recordedSheets( page: Page ): Promise< RecordedSheets > {
	return page.evaluate( ( { key, properties } ) => {
		const state = ( window as unknown as Record< string, { baselines: Map< Element, string >; widths: Array< Map< Element, Record< string, string[] > > > } | undefined > )[ key ];
		if ( ! state ) return [];
		const owners: Array< { owner: number; values: Array< Record< string, string[] > | null > } > = [];
		const volatile = new Set< Element >();
		for ( const width of state.widths ) for ( const style of width.keys() ) volatile.add( style );
		const parse = ( text: string ) => {
			const values: Record< string, string[] > = {};
			const sheet = new CSSStyleSheet();
			try { sheet.replaceSync( text ); } catch { return null; }
			for ( let index = 0; index < sheet.cssRules.length; index++ ) {
				const rule = sheet.cssRules[ index ];
				if ( ! ( rule instanceof CSSStyleRule ) ) continue;
				for ( let property = 0; property < properties.length; property++ ) {
					const value = rule.style.getPropertyValue( properties[ property ]! ).trim();
					if ( value ) ( values[ `${ rule.selectorText }\n${ properties[ property ] }` ] ??= [] ).push( value );
				}
			}
			return values;
		};
		const styles = [ ...document.querySelectorAll( 'style' ) ];
		for ( const style of volatile ) {
			const owner = styles.indexOf( style as HTMLStyleElement );
			if ( owner < 0 ) continue;
			// One entry per sampled width, in sample order; an unchanged width reads the baseline text.
			const baseline = parse( state.baselines.get( style ) ?? '' );
			owners.push( { owner, values: state.widths.map( width => width.get( style ) ?? baseline ) } );
		}
		return owners;
	}, { key: STATE_KEY, properties: OFFSET_PROPERTIES } );
}

/** Every learnable offset of a recorded sheet, with the widths where it held one pixel declaration. */
function* sheetSeries( recorded: RecordedSheets, widths: readonly number[] ): Generator< { owner: number; selector: string; property: string; samples: GeometrySample[] } > {
	for ( const { owner, values } of recorded ) {
		const ids = new Set( values.flatMap( value => Object.keys( value ?? {} ) ) );
		for ( const id of ids ) {
			const [ selector, property ] = id.split( '\n' ) as [ string, string ];
			// A pseudo-element cannot sit inside :is(); such a rule stays frozen.
			if ( /::|:(?:before|after|first-line|first-letter|marker|placeholder)\b/i.test( selector ) ) continue;
			const samples: GeometrySample[] = [];
			for ( let index = 0; index < widths.length; index++ ) {
				const declared = values[ index ]?.[ id ];
				const match = declared?.length === 1 ? /^(-?\d+(?:\.\d+)?)px$/.exec( declared[ 0 ]! ) : null;
				if ( match ) samples.push( { viewport: widths[ index ]!, value: Number( match[ 1 ] ) } );
			}
			yield { owner, selector, property, samples };
		}
	}
}

/**
 * The offsets recorded so far as geometry series, so adaptive sampling refines
 * runtime-written sheets by the same evidence as inline geometry. A width where
 * the offset held no single pixel declaration is absent from its series.
 */
export async function runtimeSheetSeries( page: Page, widths: readonly number[] ): Promise< GeometrySample[][] > {
	return [ ...[ ...sheetSeries( await recordedSheets( page ), widths ) ].map( series => series.samples ), ...await fittedSeries( page, widths ) ];
}

/**
 * Each fitted size that shrank the text at the capture width, per sampled
 * width: the size where the runtime shrank the text, 0 where it wrote the
 * authored one, so sampling locates where shrinking starts and ends.
 */
function fittedSeries( page: Page, widths: readonly number[] ): Promise< GeometrySample[][] > {
	return page.evaluate( ( { key, widths } ) => {
		const state = ( window as unknown as Record< string, { fitted: Array< Map< Element, Record< string, FittedValue[] > > >; shrunk: Map< Element, Record< string, FittedValue[] > > } | undefined > )[ key ];
		const series: Array< Array< { viewport: number; value: number } > > = [];
		for ( const [ style, values ] of state?.shrunk ?? [] ) {
			for ( const [ id, declared ] of Object.entries( values ) ) {
				if ( declared.length !== 1 || declared[ 0 ]!.authored ) continue;
				series.push( widths.map( ( viewport, index ) => {
					const sheet = state!.fitted[ index ]?.get( style );
					const held = sheet ? sheet[ id ]?.[ 0 ] : declared[ 0 ];
					return { viewport, value: ! held || held.authored ? 0 : Number.parseFloat( held.value ) || 0 };
				} ) );
			}
		}
		return series;
	}, { key: STATE_KEY, widths: [ ...widths ] } );
}

/**
 * Learn rules from the recorded sweep, write each beside its owning sheet, and
 * keep only rules that reproduce the capture width's geometry. `ladder` names
 * the widths an adaptive sweep skipped inside straight intervals; they are
 * interpolated before fitting (see interpolateSamples).
 */
export async function applyRuntimeSheetRules( page: Page, widths: readonly number[], ladder: readonly number[] = widths ): Promise< { applied: number; unmodelled: number; pruned: number } > {
	const byOwner = new Map< number, RuntimeSheetRule[] >();
	let unmodelled = 0;
	const recorded = await recordedSheets( page );
	const pruned = await pruneFittedDeclarations( page, recorded.map( sheet => sheet.owner ), widths );
	await page.evaluate( key => { delete ( window as unknown as Record< string, unknown > )[ key ]; }, STATE_KEY );
	for ( const { owner, selector, property, samples: observed } of sheetSeries( recorded, widths ) ) {
		// Every width must observe exactly one pixel declaration; anything
		// else is not one relationship the copy can reproduce.
		if ( observed.length !== widths.length ) continue;
		const samples = interpolateSamples( observed, widths, ladder );
		const spread = Math.max( ...samples.map( sample => sample.value ) ) - Math.min( ...samples.map( sample => sample.value ) );
		if ( spread <= TOLERANCE_PX ) continue;
		const segments = offsetSegments( samples );
		if ( segments === null ) { unmodelled++; continue; }
		const rules = byOwner.get( owner ) ?? [];
		rules.push( { selector, property, css: segmentedCss( selector, property, segments ) } );
		byOwner.set( owner, rules );
	}
	if ( byOwner.size === 0 ) return { applied: 0, unmodelled, pruned };

	const rejected = await page.evaluate( ( { owners, attribute, tolerance } ) => {
		const styles = [ ...document.querySelectorAll( 'style' ) ];
		let rejectedCount = 0;
		for ( const [ owner, rules ] of owners ) {
			const source = styles[ owner ];
			if ( ! source?.isConnected ) { rejectedCount += rules.length; continue; }
			const learned = document.createElement( 'style' );
			learned.setAttribute( attribute, '' );
			source.after( learned );
			const kept: string[] = [];
			for ( const rule of rules ) {
				let targets: Element[];
				try { targets = [ ...document.querySelectorAll( rule.selector ) ]; } catch { rejectedCount++; continue; }
				const before = targets.map( target => target.getBoundingClientRect() );
				learned.textContent = [ ...kept, rule.css ].join( '\n' );
				const reproduced = targets.every( ( target, index ) => {
					const after = target.getBoundingClientRect();
					return Math.abs( after.x - before[ index ]!.x ) <= tolerance && Math.abs( after.y - before[ index ]!.y ) <= tolerance;
				} );
				if ( reproduced ) kept.push( rule.css );
				else rejectedCount++;
			}
			learned.textContent = kept.join( '\n' );
			if ( ! kept.length ) learned.remove();
		}
		return rejectedCount;
	}, { owners: [ ...byOwner ], attribute: RUNTIME_SHEET_RULES_ATTRIBUTE, tolerance: TOLERANCE_PX } );
	const total = [ ...byOwner.values() ].reduce( ( sum, rules ) => sum + rules.length, 0 );
	return { applied: total - rejected, unmodelled: unmodelled + rejected, pruned };
}

/**
 * Drop fitted declarations the authored cascade already reproduces.
 *
 * A runtime fitting text to its container (a tagline sized to the largest class
 * size that fits) writes the authored size for the current width into its own
 * sheet, often `!important`. Frozen, that declaration overrides the source's own
 * responsive rules at every other width. When removing it leaves every target's
 * computed value unchanged at the capture width, it carries nothing the copy
 * needs. One that differs (text actually shrunk to fit) is kept at the sampled
 * widths where the runtime shrank the text, each run of equal values reaching
 * to the next sampled width; where the runtime wrote the authored value, the
 * source's own rules apply. A runtime that does not return to its capture-width
 * text when the sweep revisits that width depends on the widths before it (it
 * only ever shrinks), so its other sizes prove nothing and the one it had at
 * the capture width stays.
 *
 * The live page is left as the runtime drew it. Each pruned sheet is recorded
 * as a marker the initial-document projection uses to replace that sheet's
 * capture-width text.
 */
async function pruneFittedDeclarations( page: Page, owners: readonly number[], widths: readonly number[] ): Promise< number > {
	if ( ! owners.length ) return 0;
	return page.evaluate( ( { owners, properties, attribute, key, widths } ) => {
		const styles = [ ...document.querySelectorAll( 'style' ) ];
		const state = ( window as unknown as Record< string, { fitted: Array< Map< Element, Record< string, FittedValue[] > > >; shrunk: Map< Element, Record< string, FittedValue[] > > } | undefined > )[ key ];
		const ascending = widths.map( ( width, index ) => ( { width, sheets: state?.fitted[ index ] } ) ).sort( ( a, b ) => a.width - b.width );
		/** The rule's value in width-scoped rules, or null when the sweep gives no reason to scope it. */
		const scoped = ( style: Element, selector: string, property: string, value: string, priority: string ): string[] | null => {
			if ( state?.shrunk.get( style )?.[ `${ selector }\n${ property }` ]?.length !== 1 ) return null;
			const values: Array< string | null > = [];
			for ( const { sheets } of ascending ) {
				const sheet = sheets?.get( style );
				// An unchanged sheet still holds the capture-width value.
				if ( ! sheet ) { values.push( value ); continue; }
				const declared = sheet[ `${ selector }\n${ property }` ] ?? [];
				if ( declared.length > 1 ) return null;
				values.push( declared[ 0 ] && ! declared[ 0 ].authored ? declared[ 0 ].value : null );
			}
			if ( values.every( held => held === value ) ) return null;
			const rules: string[] = [];
			for ( let start = 0; start < values.length; ) {
				let end = start + 1;
				while ( end < values.length && values[ end ] === values[ start ] ) end++;
				const bounds = [ ...( start > 0 ? [ `(min-width:${ ascending[ start ]!.width }px)` ] : [] ), ...( end < values.length ? [ `(max-width:${ ascending[ end ]!.width - 0.02 }px)` ] : [] ) ];
				if ( values[ start ] !== null ) rules.push( `@media ${ bounds.join( ' and ' ) }{${ selector }{${ property }:${ values[ start ] }${ priority ? ' !important' : '' }}}` );
				start = end;
			}
			return rules;
		};
		let count = 0;
		for ( const owner of owners ) {
			const style = styles[ owner ];
			if ( ! ( style instanceof HTMLStyleElement ) || ! style.isConnected || ! style.sheet ) continue;
			const pruned: string[] = [];
			let removed = 0;
			for ( const rule of style.sheet.cssRules ) {
				if ( ! ( rule instanceof CSSStyleRule ) ) { pruned.push( rule.cssText ); continue; }
				const copy = rule.style.cssText;
				const kept: string[] = [];
				for ( const property of properties ) {
					const value = rule.style.getPropertyValue( property );
					if ( ! value ) continue;
					let targets: Element[];
					try { targets = [ ...document.querySelectorAll( rule.selectorText ) ]; } catch { continue; }
					if ( ! targets.length ) continue;
					const priority = rule.style.getPropertyPriority( property );
					const before = targets.map( target => getComputedStyle( target ).getPropertyValue( property ) );
					rule.style.removeProperty( property );
					if ( targets.every( ( target, index ) => getComputedStyle( target ).getPropertyValue( property ) === before[ index ] ) ) { removed++; continue; }
					const rules = scoped( style, rule.selectorText, property, value, priority );
					if ( rules ) { removed++; kept.push( ...rules ); }
					else rule.style.setProperty( property, value, priority );
				}
				pruned.push( rule.cssText, ...kept );
				rule.style.cssText = copy;
			}
			if ( ! removed ) continue;
			count += removed;
			const marker = document.createElement( 'style' );
			marker.setAttribute( attribute, style.textContent ?? '' );
			marker.media = 'not all';
			marker.textContent = pruned.join( '\n' );
			document.head.appendChild( marker );
		}
		return count;
	}, { owners, properties: FITTED_PROPERTIES, attribute: RUNTIME_SHEET_PRUNED_ATTRIBUTE, key: STATE_KEY, widths: [ ...widths ] } );
}
