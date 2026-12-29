import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import type { Page } from 'playwright';
import { orElse } from '../failure-class.js';

export const DROPDOWN_ANCESTOR_ATTRIBUTE_PATTERN = /^(?:class|style|hidden|aria-[a-z0-9-]+|data-(?!lib-|dla-|blocks-engine-capture-)[a-z0-9_.:-]+)$/;

/**
 * Farthest ancestor inspected above a trigger. Only changed ancestors are
 * recorded, so a deeply nested page costs no evidence; this bounds the walk.
 */
export const MAX_DROPDOWN_ANCESTOR_DEPTH = 64;

export interface CapturedDropdownAncestorState {
	status: 'verified' | 'unverified';
	reason?: string;
	ancestors: Array< {
		selector: string;
		tag: string;
		depth: number;
		closed: Record< string, string | null >;
		opened: Record< string, string | null >;
		/** `class` in closed/opened holds only the tokens opening removed/added. */
		classTokensOnly?: true;
	} >;
	/** Class-token deltas, addressed within the authored trigger; empty selector is self. */
	trigger?: Array< { selector: string; tag: string; closed: { class: string }; opened: { class: string }; classTokensOnly: true } >;
	/** The trigger's own text at rest and while the panel is open, when they differ and closing restored the first. */
	triggerLabel?: { closed: string; opened: string };
	placement?: {
		parentSelector: string;
		/** Steps up from the trigger; 0 when the mount slot is outside its ancestors. */
		parentDepth: number;
		beforeSelector: string | null;
		position: string;
	};
}

interface AncestorSnapshot {
	trigger?: { node: Element; label: string };
	placement?: { parent: Element; before: Element | null };
	rows: Array< {
		node: Element;
		selector: string;
		tag: string;
		depth: number;
		closed: Record< string, string | null >;
		opened?: Record< string, string | null >;
		relativeSelector?: string;
	} >;
	reason?: string;
}
type CaptureGlobals = typeof globalThis & {
	__dlaPanelSelectors?: WeakMap< Element, string >;
	__dlaDropdownAncestors?: AncestorSnapshot;
};

/** Reuse identities recorded before source actions can mount or reorder nodes. */
export async function rememberDropdownAncestors( page: Page, triggerSelector: string ): Promise< void > {
	await ensurePageHelpers(page);
	await page.locator( triggerSelector ).first().evaluate( ( trigger, { pattern, maxDepth } ) => {
		const globals = globalThis as CaptureGlobals;
		const allowed = new RegExp( pattern );
		const snapshot: AncestorSnapshot = { rows: [] };
		globals.__dlaDropdownAncestors = snapshot;
		snapshot.trigger = { node: trigger, label: ( trigger.textContent ?? '' ).replace( /\s+/g, ' ' ).trim() };
		const nodes = [ trigger, ...trigger.querySelectorAll( '*' ) ];
		if ( nodes.length > 128 ) { snapshot.reason = 'trigger-node-limit'; return; }
		for ( const node of nodes ) {
			const selector = globals.__dlaPanelSelectors?.get( node );
			if ( !selector ) { snapshot.reason = 'source-identity-unavailable'; return; }
			const path = node === trigger ? '' : window.__dlaPage.selectorPath(node, { stop: trigger, prefix: ':scope > ', tag: 'omit', index: 'child' });
			snapshot.rows.push( { node, selector, tag: node.tagName.toLowerCase(), depth: 0,
				closed: { class: node.getAttribute( 'class' ) }, relativeSelector: path } );
		}
		let depth = 0;
		for ( let node = trigger.parentElement; node; node = node.parentElement ) {
			if ( ++depth > maxDepth ) { snapshot.reason = 'ancestor-limit'; break; }
			const selector = globals.__dlaPanelSelectors?.get( node );
			if ( !selector ) { snapshot.reason = 'source-identity-unavailable'; break; }
			const closed: Record< string, string | null > = {};
			for ( const attribute of Array.from( node.attributes ) ) {
				if ( allowed.test( attribute.name ) ) closed[ attribute.name ] = attribute.value;
			}
			if ( Object.keys( closed ).length > 32 ) { snapshot.reason = 'ancestor-attribute-count-limit'; break; }
			snapshot.rows.push( { node, selector, tag: node.tagName.toLowerCase(), depth, closed } );
			if ( node === document.body ) break;
		}
	}, { pattern: DROPDOWN_ANCESTOR_ATTRIBUTE_PATTERN.source, maxDepth: MAX_DROPDOWN_ANCESTOR_DEPTH }, { timeout: 1000 } ).catch( async () => {
		await page.evaluate( () => { ( globalThis as CaptureGlobals ).__dlaDropdownAncestors = { rows: [], reason: 'trigger-snapshot-unavailable' }; } ).catch( orElse( undefined ) );
	} );
}

/**
 * Capture only local ancestor mutations, plus the observed source mount slot.
 * A dropdown replays in that slot, so it must be proven. A modal is mounted by
 * its consumer and only needs the ancestor changes.
 */
export async function observeDropdownAncestors( page: Page, panelSelector: string, requirePlacement = true ): Promise< CapturedDropdownAncestorState > {
	return page.locator( panelSelector ).first().evaluate( ( panel, { pattern, requirePlacement } ) => {
		const globals = globalThis as CaptureGlobals;
		const allowed = new RegExp( pattern );
		const snapshot = globals.__dlaDropdownAncestors;
		const bytes = ( value: string | null ) => new TextEncoder().encode( value ?? '' ).length;
		const tokens = ( value: string | null ) => ( value ?? '' ).split( /\s+/ ).filter( Boolean );
		// Class is a token set: a runtime that re-adds a class changes its order,
		// not its state.
		const sameValue = ( name: string, a: string | null, b: string | null ) => a === b ||
			name === 'class' && tokens( a ).sort().join( ' ' ) === tokens( b ).sort().join( ' ' );
		const result: CapturedDropdownAncestorState = { status: 'unverified', ancestors: [] };
		if ( !snapshot || snapshot.reason ) {
			return { ...result, reason: snapshot?.reason ?? 'ancestor-snapshot-unavailable' };
		}
		// Text a control swaps while open (a menu glyph) has no class to record it.
		if ( snapshot.trigger?.node.isConnected ) {
			const closed = snapshot.trigger.label, opened = ( snapshot.trigger.node.textContent ?? '' ).replace( /\s+/g, ' ' ).trim();
			if ( closed && opened && closed !== opened && bytes( closed ) <= 512 && bytes( opened ) <= 512 ) result.triggerLabel = { closed, opened };
		}
		// A framework that mounts another icon component replaces the trigger's
		// children. Their class deltas are gone with them; the ancestors' are not.
		if ( snapshot.rows.some( row => row.relativeSelector && !row.node.isConnected ) ) snapshot.rows = snapshot.rows.filter( row => !row.relativeSelector );
		for ( const row of snapshot.rows ) {
			if ( !row.node.isConnected ) return { ...result, reason: 'ancestor-replaced' };
			const opened: Record< string, string | null > = {};
			for ( const attribute of Array.from( row.node.attributes ) ) {
				if ( row.relativeSelector !== undefined ? attribute.name === 'class' : allowed.test( attribute.name ) ) opened[ attribute.name ] = attribute.value;
			}
			if ( Object.keys( opened ).length > 32 ) return { ...result, reason: 'ancestor-attribute-count-limit' };
			row.opened = opened;
			// Spread, not Array.from: a legacy page library (Prototype.js) replaces
			// Array.from with one that returns [] for a Set.
			const changed = [ ...new Set( [ ...Object.keys( row.closed ), ...Object.keys( opened ) ] ) ].filter( name => !sameValue( name, row.closed[ name ] ?? null, opened[ name ] ?? null ) );
			if ( changed.length > 32 ) return { ...result, reason: 'ancestor-attribute-count-limit' };
			// Values are bounded by the smallest bound a consumer applies: Blocks
			// Engine keeps values up to 2 KiB. Consumers replay class as tokens, so a
			// longer class list (a Squarespace body carries its whole style
			// configuration) is recorded as the tokens opening removed and added,
			// plus a few unchanged tokens in both states. Those still identify the
			// element to a consumer that matches an ancestor by its closed tokens,
			// and replaying them is a no-op.
			let classTokensOnly = false;
			const evidence = changed.map( name => {
				const closed = row.closed[ name ] ?? null, open = opened[ name ] ?? null;
				if ( name !== 'class' || row.relativeSelector === undefined && ![ closed, open ].some( value => bytes( value ) > 2048 ) ) return [ name, closed, open ] as const;
				classTokensOnly = true;
				const before = tokens( closed ), after = tokens( open );
				const kept = row.relativeSelector === undefined ? before.filter( token => after.includes( token ) ).slice( 0, 3 ) : [];
				return [ name, [ ...kept, ...before.filter( token => !after.includes( token ) ) ].join( ' ' ), [ ...kept, ...after.filter( token => !before.includes( token ) ) ].join( ' ' ) ] as const;
			} );
			if ( evidence.some( ( [ , closed, open ] ) => bytes( closed ) > 2048 || bytes( open ) > 2048 ) ) return { ...result, reason: 'ancestor-attribute-limit' };
			if ( changed.length > 0 ) {
				if ( row.relativeSelector !== undefined ) {
					const [ , closed, open ] = evidence[ 0 ]!;
					( result.trigger ??= [] ).push( { selector: row.relativeSelector, tag: row.tag,
						closed: { class: closed ?? '' }, opened: { class: open ?? '' }, classTokensOnly: true } );
				} else result.ancestors.push( { selector: row.selector, tag: row.tag, depth: row.depth,
					closed: Object.fromEntries( evidence.map( ( [ name, closed ] ) => [ name, closed ] ) ),
					opened: Object.fromEntries( evidence.map( ( [ name, , open ] ) => [ name, open ] ) ),
					...( classTokensOnly ? { classTokensOnly: true as const } : {} ),
				} );
				if ( new TextEncoder().encode( JSON.stringify( result ) ).length > 32768 ) return { ...result, ancestors: [], trigger: [], reason: 'ancestor-state-byte-limit' };
			}
		}
		// Some sites mount every menu in one empty element kept for that, beside the
		// page content, and position it from there. That slot rested in the source
		// too, so it is as proven as an ancestor.
		const mount = panel.parentElement;
		const mountSelector = mount ? globals.__dlaPanelSelectors?.get( mount ) : undefined;
		const parent = snapshot.rows.find( row => row.node === mount ) ??
			( mount && mountSelector ? { node: mount, selector: mountSelector, depth: 0 } : undefined );
		const before = panel.nextElementSibling;
		const beforeSelector = before ? globals.__dlaPanelSelectors?.get( before ) : null;
		if ( !parent || before && !beforeSelector ) return requirePlacement ? { ...result, reason: 'panel-slot-unproven' } : result;
		snapshot.placement = { parent: parent.node, before };
		result.placement = { parentSelector: parent.selector, parentDepth: parent.depth, beforeSelector: beforeSelector ?? null, position: getComputedStyle( panel ).position };
		if ( new TextEncoder().encode( JSON.stringify( result ) ).length > 32768 ) return { status: 'unverified' as const, ancestors: [], reason: 'ancestor-state-byte-limit' };
		return result;
	}, { pattern: DROPDOWN_ANCESTOR_ATTRIBUTE_PATTERN.source, requirePlacement }, { timeout: 1000 } ).catch( orElse( ( { status: 'unverified' as const, ancestors: [], reason: 'panel-snapshot-unavailable' } ) ) );
}

/**
 * A captured transition is replayable only when source actions restore its owner.
 * An ancestor change that outlives the closed panel (an input-modality class, a
 * measured height) is not what opens it, so it is left out of the evidence; a
 * class is judged token by token, and a token only closing adds is ignored. At
 * least one ancestor change must be restored, and every trigger change must be.
 */
export async function verifyDropdownRestoration( page: Page, state: CapturedDropdownAncestorState, panelSelector: string ): Promise< CapturedDropdownAncestorState > {
	const verified = await verifyAncestorRestoration( page, state, panelSelector );
	if ( ! verified.triggerLabel ) return verified;
	// A label closing left changed is dropped alone: the ancestors stand without it.
	const restored = verified.status === 'verified' && await page.evaluate( closed => {
		const node = ( globalThis as CaptureGlobals ).__dlaDropdownAncestors?.trigger?.node;
		return Boolean( node?.isConnected ) && ( node!.textContent ?? '' ).replace( /\s+/g, ' ' ).trim() === closed;
	}, verified.triggerLabel.closed ).catch( orElse( false ) );
	if ( restored ) return verified;
	const { triggerLabel: _triggerLabel, ...rest } = verified;
	return rest;
}

async function verifyAncestorRestoration( page: Page, state: CapturedDropdownAncestorState, panelSelector: string ): Promise< CapturedDropdownAncestorState > {
	if ( state.reason ) return state;
	const probe = ( { selector, settled }: { selector: string; settled: boolean } ) => {
		const snapshot = ( globalThis as CaptureGlobals ).__dlaDropdownAncestors;
		const tokens = ( value: string | null ) => ( value ?? '' ).split( /\s+/ ).filter( Boolean ).sort().join( ' ' );
		const restored = ( node: Element, name: string, closed: string | null ) => {
			const current = node.getAttribute( name );
			return current === closed || name === 'class' && tokens( current ) === tokens( closed );
		};
		const panelVisible = Array.from( document.querySelectorAll( selector ) ).some( panel =>
			window.__dlaPage.visible( panel, { geometry: 'viewport-overlap', minSize: 8, opacity: 'all-ancestors' } ) );
		if ( !snapshot || panelVisible || snapshot.placement && !snapshot.placement.parent.isConnected || snapshot.placement?.before && !( snapshot.placement.before.isConnected && snapshot.placement.before.parentElement === snapshot.placement.parent ) ) return false;
		const persisted: Array< { depth: number; name: string; current: string | null } > = [];
		for ( const row of snapshot.rows ) {
			if ( !row.node.isConnected || document.querySelectorAll( row.selector ).length !== 1 || document.querySelector( row.selector ) !== row.node ) return false;
			for ( const name of new Set( [ ...Object.keys( row.closed ), ...Object.keys( row.opened ?? {} ) ] ) ) {
				if ( restored( row.node, name, row.closed[ name ] ?? null ) ) continue;
				if ( settled || row.depth === 0 ) return false;
				persisted.push( { depth: row.depth, name, current: row.node.getAttribute( name ) } );
			}
		}
		return { persisted };
	};
	try {
		await page.waitForFunction( probe, { selector: panelSelector, settled: true }, { timeout: 1000 } );
		return { ...state, status: 'verified' };
	} catch {
		const outcome = await page.evaluate( probe, { selector: panelSelector, settled: false } ).catch( orElse( false as const ) );
		const persisted = new Map( outcome ? outcome.persisted.map( ( { depth, name, current } ) => [ `${ depth } ${ name }`, current ] ) : [] );
		const ancestors = state.ancestors.flatMap( row => {
			const closed: Record< string, string | null > = {}, opened: Record< string, string | null > = {};
			for ( const name of Object.keys( row.closed ) ) {
				const key = `${ row.depth } ${ name }`, open = row.opened[ name ] ?? null;
				const value = ! persisted.has( key ) ? open : name === 'class' ? restoredOpenClass( row.closed[ name ] ?? null, open, persisted.get( key ) ?? null ) : undefined;
				if ( value === undefined ) continue;
				closed[ name ] = row.closed[ name ] ?? null;
				opened[ name ] = value;
			}
			return Object.keys( closed ).length > 0 ? [ { ...row, closed, opened } ] : [];
		} );
		if ( outcome && ancestors.length > 0 ) return { ...state, status: 'verified', ancestors };
		return { ...state, reason: 'ancestor-restoration-unverified' };
	}
}

/** The open class list limited to the changes closing undid; undefined when it undid none. */
function restoredOpenClass( closed: string | null, opened: string | null, current: string | null ): string | undefined {
	const [ before, during, after ] = [ closed, opened, current ].map( value => ( value ?? '' ).split( /\s+/ ).filter( Boolean ) ) as [ string[], string[], string[] ];
	const added = during.filter( token => ! before.includes( token ) && ! after.includes( token ) );
	const removed = before.filter( token => ! during.includes( token ) && after.includes( token ) );
	return added.length + removed.length > 0 ? [ ...before.filter( token => ! removed.includes( token ) ), ...added ].join( ' ' ) : undefined;
}
