// src/lib/screenshot/selectable-set-facts.ts
//
// In-page collectors for selectable-set capture. Each exported function is
// serialized into the page by page.evaluate / JSHandle.evaluate, so it must
// stay self-contained: no imported values or outer bindings. Collectors drive
// and read the live document — activations, bounded observation windows,
// restores and snapshots — and return plain facts. Every decision over those
// facts is in selectable-set-decisions.ts and runs in Node between two
// evaluates. Live element references stay in the page, on the probe object
// `createSelectableProbe` / `extendSelectableProbe` return as a JSHandle;
// collectors receive that handle as their top-level receiver, never nested in
// an argument object, because the capture's probe realm resolves handles only
// at the top level.
//
import type { ChoiceEffect } from './interaction-capture.js';
import type {
	HistoryReplayFact,
	MemberProbeFact,
	RawSelectableRecord,
	SelectionFact,
} from './selectable-set-decisions.js';

export interface SelectableProbeOptions {
	dismissBinding: string;
	maxMembers: number;
	maxDriveMs: number;
	settleMs: number;
	quietMs: number;
	busyMs: number;
	maxCandidateScan: number;
	maxPointerCandidates: number;
	skip?: string;
}

type ActivationResult = { ok: true; external: boolean } | { ok: false; error: string; navigated?: boolean };

/**
 * The shared activation, observation and description primitives. The drive
 * deadline starts here, before candidates are collected.
 */
export function createSelectableProbe( options: SelectableProbeOptions ) {
	const globalWithName = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
	if ( typeof globalWithName.__name === 'undefined' ) globalWithName.__name = ( fn ) => fn;
	// Capture can freeze the source's calendar time for reproducible rendering.
	// Probe windows still need an advancing, monotonic clock.
	const now = performance.now.bind( performance );
	const deadline = now() + options.maxDriveMs;
	const expired = () => now() >= deadline;
	const wait = ( ms: number ) => new Promise( ( resolve ) => setTimeout( resolve, ms ) );
	const observationWindowMs = Math.min( 2_500, Math.max( options.settleMs * 4, 1_200 ) );
	const sourceSelector = ( element: Element ) => window.__dlaPage.selectorPath( element, { stop: document.body, prefix: 'body > ', id: 'unique-target', index: 'if-repeated', escape: 'punctuation' } );
	const visible = ( element: Element ) => window.__dlaPage.visible( element, { opacity: 'own' } );
	const textOf = ( element: Element ) => ( element.textContent || '' ).replace( /\s+/g, ' ' ).trim();
	// innerText reflects rendered visibility, unlike textContent which includes
	// pre-rendered tab panels hidden by CSS classes.
	const visibleTextOf = ( element: Element ) =>
		( ( element as HTMLElement ).innerText ?? textOf( element ) ).replace( /\s+/g, ' ' ).trim();
	const fingerprint = ( element: Element ) => {
		const hidden = element.hasAttribute( 'hidden' ) || element.getAttribute( 'aria-hidden' ) === 'true';
		let visibleChildren = 0;
		for ( const child of Array.from( element.children ) ) {
			if ( visible( child ) ) visibleChildren++;
		}
		return `${ hidden }|${ element.childElementCount }|${ visibleChildren }|${ visibleTextOf( element ) }`;
	};
	const isChrome = ( element: Element ) =>
		Boolean( element.closest( 'header, footer, nav, [role="banner"], [role="navigation"], [role="contentinfo"]' ) );
	const isNavigable = ( element: Element ) => {
		if ( element.tagName !== 'A' ) return false;
		const href = ( element.getAttribute( 'href' ) ?? '' ).trim();
		if ( ! href || href === '#' || href.startsWith( '#' ) ) return false;
		// Script pseudo-URLs run a handler instead of navigating anywhere.
		if ( /^(?:javascript|vbscript|data):/i.test( href ) ) return false;
		return true;
	};
	const currentRoute = () => `${ location.pathname }${ location.search }`;
	/**
	 * A probe click must not leave the page. A committed navigation destroys
	 * the execution context, and the capture evidence installed on the page
	 * with it, so a route that was otherwise complete fails.
	 *
	 * Cancelling at `document` -- the last hop before `window` -- lets every
	 * listener the page installed run first, so the set is still driven. Only
	 * the follow-through that navigates is cancelled: other default actions
	 * (a label checking its radio, a summary opening its details) are how some
	 * sets change their region at all.
	 */
	const preventNavigation = ( event: Event ) => {
		if ( event.type === 'submit' ) {
			event.preventDefault();
			return;
		}
		const anchor = event.target instanceof Element ? event.target.closest( 'a[href]' ) : null;
		if ( anchor && isNavigable( anchor ) ) event.preventDefault();
	};
	// An activation has settled once the document has been quiet for a short
	// window after its last mutation. Observation starts before the click so
	// synchronous handlers count. A click that mutates nothing keeps the full
	// settle window, so late asynchronous responses are still observed;
	// callers that compare regions keep their own bounded change polling.
	const observeSettle = () => {
		const started = now();
		let lastMutation = -Infinity;
		let lastScroll = -Infinity;
		const observer = new MutationObserver( () => { lastMutation = now(); } );
		observer.observe( document, { subtree: true, childList: true, attributes: true, characterData: true } );
		// A smooth scroll passes the positions between its ends, and a listener
		// marks each one it passes, so the state is not settled until it stops.
		const onScroll = () => { lastScroll = now(); };
		document.addEventListener( 'scroll', onScroll, { capture: true, passive: true } );
		const stop = () => {
			observer.disconnect();
			document.removeEventListener( 'scroll', onScroll, { capture: true } );
		};
		const settled = () => new Promise< void >( ( resolve ) => {
			const tick = () => {
				const at = now();
				const elapsed = at - started;
				// A region that declares itself busy is still loading its content, so
				// it holds the window open up to the shared change-observation bound.
				const busy = elapsed < options.busyMs &&
					( at - lastScroll < options.quietMs || document.querySelector( '[aria-busy="true"]' ) !== null );
				const quiet = lastMutation !== -Infinity && at - lastMutation >= options.quietMs;
				if ( at >= deadline || ! busy && ( quiet || elapsed >= options.settleMs ) ) {
					stop();
					resolve();
					return;
				}
				setTimeout( tick, 25 );
			};
			tick();
		} );
		return { settled, stop };
	};
	const activate = async ( element: Element ): Promise< ActivationResult > => {
		if ( expired() ) return { ok: false, error: 'time budget spent' };
		// A member that opens another window (a share or print button) acts
		// outside this document. The trap also keeps the probe from opening it.
		let external = false;
		const openDescriptor = Object.getOwnPropertyDescriptor( window, 'open' );
		let restoreOpen = () => {};
		try {
			if ( ! openDescriptor || openDescriptor.configurable ) {
				Object.defineProperty( window, 'open', { configurable: true, writable: true, value: () => { external = true; return null; } } );
				restoreOpen = () => { if ( openDescriptor ) Object.defineProperty( window, 'open', openDescriptor ); else Reflect.deleteProperty( window, 'open' ); };
			}
		} catch { /* a frozen window.open stays untrapped */ }
		const modalSelector = 'dialog,[role="dialog"],[aria-modal="true"]';
		const openBefore = new Set( Array.from( document.querySelectorAll( modalSelector ) ).filter( visible ) );
		const focusBefore = document.activeElement;
		const before = currentRoute();
		const beforeState = history.state;
		let clickError: string | undefined;
		let settle: ReturnType< typeof observeSettle > | undefined;
		document.addEventListener( 'click', preventNavigation );
		document.addEventListener( 'submit', preventNavigation );
		try {
			// A smooth scroll would still be moving the page while the panel is swept.
			if ( element instanceof HTMLElement ) element.scrollIntoView( { block: 'center', inline: 'center', behavior: 'instant' } );
			settle = observeSettle();
			// Tab runtimes commonly select on mousedown rather than click, so a
			// bare click() leaves their panels untouched.
			if ( ( element.getAttribute( 'role' ) || '' ).toLowerCase() === 'tab' ) {
				for ( const type of [ 'pointerdown', 'mousedown', 'pointerup', 'mouseup' ] ) {
					const init = { bubbles: true, cancelable: true, composed: true, view: window, button: 0 };
					element.dispatchEvent( type.startsWith( 'pointer' ) ? new PointerEvent( type, init ) : new MouseEvent( type, init ) );
				}
			}
			const click = ( element as HTMLElement ).click;
			if ( typeof click === 'function' ) {
				click.call( element );
			} else {
				element.dispatchEvent( new MouseEvent( 'click', { bubbles: true, cancelable: true, composed: true, view: window } ) );
			}
			await settle.settled();
		} catch ( error ) {
			clickError = ( error instanceof Error ? error.message : String( error ) ).slice( 0, 500 );
		} finally {
			settle?.stop();
			restoreOpen();
			// A member can be a modal opener rather than a shared-region driver.
			// Undo that side effect even when activation failed or changed route,
			// before another member (including a restoration action) is driven.
			const opened = Array.from( document.querySelectorAll( modalSelector ) )
				.filter( ( modal ) => visible( modal ) && ! openBefore.has( modal ) );
			try {
				const dismiss = ( window as unknown as Record< string, ( selector: string, trigger: string ) => Promise< void > > )[ options.dismissBinding ];
				for ( const modal of opened ) {
					if ( visible( modal ) ) await dismiss( sourceSelector( modal ), sourceSelector( element ) );
				}
				if ( opened.length && opened.every( ( modal ) => ! modal.isConnected || ! visible( modal ) ) &&
					focusBefore instanceof HTMLElement && focusBefore.isConnected ) focusBefore.focus( { preventScroll: true } );
			} finally {
				document.removeEventListener( 'click', preventNavigation );
				document.removeEventListener( 'submit', preventNavigation );
			}
		}
		if ( clickError !== undefined ) return { ok: false, error: clickError };
		if ( currentRoute() !== before ) {
			try {
				history.pushState( beforeState, '', before );
				window.dispatchEvent( new PopStateEvent( 'popstate', { state: beforeState } ) );
			} catch {
				/* ignore */
			}
			return { ok: false, error: 'navigated', navigated: true };
		}
		return { ok: true, external };
	};
	/*
	 * A panel mounted by a click starts in its pre-reveal pose, and the page-level
	 * entrance stamp already ran before the click. Scroll through the panel so the
	 * source's own viewport observers fire, let the transitions run, then stamp, so
	 * the snapshot carries the same entrance evidence as the default page content.
	 *
	 * A loaded renderer can go several steps without a frame, and an observer never
	 * reports what the sweep passed in between. A document notifies its observers
	 * in one task, so once an observer created after the scroll has answered, the
	 * source's have seen that position before the next timer. A page that never
	 * answers costs one bounded wait per panel, then the sweep keeps its fixed pace.
	 */
	const revealEntrances = async ( region: Element ) => {
		const entrances = ( window as typeof window & { __dlaEntrances?: { stamp(): void } } ).__dlaEntrances;
		if ( ! entrances ) return;
		const { scrollX: startX, scrollY: startY } = window;
		try {
			const rect = region.getBoundingClientRect();
			const top = Math.max( 0, rect.top + window.scrollY - window.innerHeight * 0.25 );
			const bottom = rect.bottom + window.scrollY;
			const step = Math.max( 120, window.innerHeight * 0.5 );
			let notifyBudgetMs = 2_500;
			const observersNotified = async () => {
				const started = now();
				await new Promise< void >( ( resolve ) => {
					const finish = () => { observer.disconnect(); clearTimeout( timer ); resolve(); };
					const observer = new IntersectionObserver( finish );
					const timer = setTimeout( finish, Math.min( notifyBudgetMs, deadline - started ) );
					observer.observe( document.documentElement );
				} );
				notifyBudgetMs -= now() - started;
			};
			for ( let y = top; y < bottom + step && ! expired(); y += step ) {
				window.scrollTo( { left: startX, top: y, behavior: 'instant' } );
				if ( notifyBudgetMs > 0 ) await observersNotified();
				await wait( 90 );
			}
			const animationDeadline = Math.min( deadline, now() + 2_500 );
			while ( now() < animationDeadline ) {
				const running = region.getAnimations( { subtree: true } ).some( ( animation ) =>
					animation.playState === 'running' && animation.effect?.getComputedTiming().iterations !== Infinity );
				if ( ! running ) break;
				await wait( 60 );
			}
			entrances.stamp();
		} catch {
			/* best-effort: the panel is still captured without entrance evidence */
		} finally {
			window.scrollTo( { left: startX, top: startY, behavior: 'instant' } );
		}
	};
	const describeTrigger = ( element: Element ) => {
		const title = element.querySelector( 'title' );
		const label = ( element.getAttribute( 'aria-label' ) || element.getAttribute( 'title' ) || title?.textContent || element.textContent || element.id || '' )
			.replace( /\s+/g, ' ' )
			.trim()
			.slice( 0, 40 );
		return {
			selector: sourceSelector( element ),
			tag: element.tagName.toLowerCase(),
			...( element.id ? { id: element.id } : {} ),
			...( element.getAttribute( 'role' ) ? { role: element.getAttribute( 'role' )! } : {} ),
			...( label ? { label } : {} ),
		};
	};
	const describeRegion = ( element: Element, html?: string ) => ( {
		selector: element.id ? `#${ window.__dlaPage.cssEscape( element.id, 'punctuation' ) }` : sourceSelector( element ),
		tag: element.tagName.toLowerCase(),
		...( element.id ? { id: element.id } : {} ),
		...( element.getAttribute( 'role' ) ? { role: element.getAttribute( 'role' )! } : {} ),
		...( html !== undefined ? { html } : {} ),
	} );
	return {
		options, now, deadline, expired, wait, observationWindowMs,
		sourceSelector, visible, textOf, visibleTextOf, fingerprint, isChrome, isNavigable,
		activate, revealEntrances, describeTrigger, describeRegion,
	};
}

export type SelectableProbeCore = ReturnType< typeof createSelectableProbe >;

type Observation = { fps: string[]; groupHtml: string; selected: Array< boolean | null > };
/** An outside element's `hidden` attribute, and its text when it has no child elements. */
type OutsideState = { hidden: boolean; text: string | null };

type GroupState = {
	root: Element;
	members: Element[];
	original?: Element;
	candidates: Element[];
	/** Distinct fingerprints seen per candidate; index 0 is the initial one. */
	fpSeen: string[][];
	initialFp: string[];
	initialHtml: string[];
	toggleGroup: boolean;
	initialGroupHtml: string;
	initialSelected: Array< boolean | null >;
	observations: Observation[];
	navigated: boolean;
	restorationError?: string;
	restorationIndex?: number;
	// A full pass that activated every member without reaching the initial
	// state proves no single activation restores it. Repeating the pass
	// cannot establish the activation-determined restoration replay needs.
	restorationExhausted: boolean;
	// Only groups observed changing after activate() returns need polling.
	// Immediate and inert groups keep a single read.
	observedChoiceLatencyMs?: number;
	choiceMetadata?: Pick< NonNullable< RawSelectableRecord[ 'choiceGroup' ] >, 'group' | 'choices' >;
	transitions: Map< number, string >;
	/** Scroll containers outside the group, with their initial position. */
	scrollers: Array< { element: Element; left: number; top: number; child: number } >;
	/** Per activated member, the child each scroller was left at (see `scrolledChild`). */
	scrolled: Map< number, number[] >;
	/** Elements outside the group that a choice may hide, show or relabel. */
	outside: Element[];
	/** Per activated member, the state it left each outside element in (see `outsideStates`). */
	outsideStates: Map< number, OutsideState[] >;
	/** Outside elements that did not reach the same state on every activation. */
	unstableOutside: Set< number >;
	region?: Element;
	regionIdx: number;
	afterRegion?: Element;
};

/**
 * Add the per-group state and the choice-group snapshot, restoration and
 * record helpers to the probe. Returns the same object.
 */
export function extendSelectableProbe( core: SelectableProbeCore ) {
	const { options, now, deadline, expired, wait, observationWindowMs, sourceSelector, textOf, describeTrigger, activate } = core;
	const probe = Object.assign( core, {
		groups: [] as Array< { root: Element; members: Element[] } >,
		group: undefined as GroupState | undefined,
	} );
	const current = () => probe.group!;
	/**
	 * An ARIA tab owns its panel through `aria-controls`. Runtimes that mount
	 * only the active panel leave the previous one empty, so the region that
	 * varies is the controlled panel, not the element observed initially.
	 */
	const controlledPanel = ( member: Element ): Element | null => {
		const id = ( member.getAttribute( 'aria-controls' ) || '' ).split( /\s+/ )[ 0 ] || '';
		const panel = id ? document.getElementById( id ) : null;
		return panel && panel.getAttribute( 'role' ) === 'tabpanel' && ! panel.contains( member ) ? panel : null;
	};
	const observedSelection = ( element: Element ): boolean | null => {
		for ( const attribute of [ 'aria-selected', 'aria-pressed', 'aria-current' ] ) {
			if ( element.hasAttribute( attribute ) ) return element.getAttribute( attribute ) === 'true';
		}
		if ( element instanceof HTMLInputElement && [ 'checkbox', 'radio' ].includes( element.type ) ) {
			return element.checked;
		}
		return null;
	};
	const stripUnsafe = ( clone: Element, unsafe: string ) => {
		for ( const node of Array.from( clone.querySelectorAll( unsafe ) ) ) node.remove();
		for ( const node of [ clone, ...Array.from( clone.querySelectorAll( '*' ) ) ] ) {
			for ( const attribute of Array.from( node.attributes ) ) {
				if ( /^on/i.test( attribute.name ) || attribute.name.startsWith( 'data-lib-selectable' ) ) node.removeAttribute( attribute.name );
			}
		}
		return clone.outerHTML;
	};
	const snapshotRegion = ( element: Element ) => {
		const clone = element.cloneNode( true ) as Element;
		// The clone's frames line up one to one with the live ones. A frame
		// that shows an https page in a box the reader can see is page
		// content (a video, a map), so keep it with its size and a short
		// list of attributes. Every other frame is removed.
		const liveFrames = Array.from( element.querySelectorAll( 'iframe' ) );
		const keptFrameAttributes = [ 'title', 'allow', 'allowfullscreen', 'loading', 'referrerpolicy', 'class' ];
		Array.from( clone.querySelectorAll( 'iframe' ) ).forEach( ( frame, index ) => {
			const live = liveFrames[ index ];
			// A frame with no src of its own or with srcdoc is not a page to link to.
			const rawSource = live?.hasAttribute( 'srcdoc' ) ? undefined : live?.getAttribute( 'src' )?.trim();
			let source: URL | undefined;
			if ( rawSource ) {
				try {
					source = new URL( rawSource, document.baseURI );
				} catch {
					source = undefined;
				}
			}
			const box = live?.getBoundingClientRect();
			// Opacity is not checked: a panel often fades in on scroll, so a frame inside
			// it can read as transparent while the reader sees it once the panel reveals.
			const shown = !! box && box.width > 0 && box.height > 0 &&
				( typeof live!.checkVisibility !== 'function' || live!.checkVisibility( { checkVisibilityCSS: true } ) );
			if ( ! source || source.protocol !== 'https:' || ! source.hostname || source.username || source.password || ! shown ) {
				frame.remove();
				return;
			}
			for ( const attribute of Array.from( frame.attributes ) ) {
				if ( ! keptFrameAttributes.includes( attribute.name.toLowerCase() ) ) frame.removeAttribute( attribute.name );
			}
			frame.setAttribute( 'src', source.href );
			frame.setAttribute( 'width', String( Math.max( 1, Math.round( box!.width ) ) ) );
			frame.setAttribute( 'height', String( Math.max( 1, Math.round( box!.height ) ) ) );
			frame.textContent = '';
		} );
		return stripUnsafe( clone, 'script,style,noscript' );
	};
	const snapshotChoiceGroup = ( root: Element, members: Element[] ) => {
		const clone = root.cloneNode( true ) as Element;
		// Follow each actual member's child-node path into the clone. Tag-based
		// selection also matches nested same-tag content (e.g. FAQ answers).
		for ( const [ index, member ] of members.entries() ) {
			const path: number[] = [];
			for ( let node: Node | null = member; node && node !== root; node = node.parentNode ) {
				const parent: Node | null = node.parentNode;
				if ( ! parent ) break;
				path.unshift( Array.prototype.indexOf.call( parent.childNodes, node ) );
			}
			let candidate: Node = clone;
			for ( const childIndex of path ) candidate = candidate.childNodes[ childIndex ]!;
			if ( candidate instanceof Element ) candidate.setAttribute( 'data-blocks-engine-capture-choice-index', String( index ) );
		}
		return stripUnsafe( clone, 'script,style,noscript,iframe' );
	};
	const snapshotGroup = () => snapshotChoiceGroup( current().root, current().members );
	/** The child a scroll container is scrolled to, or -1 when it rests between children. */
	const scrolledChild = ( scroller: Element ): number => {
		const boxes = Array.from( scroller.children ).map( ( child ) => child.getBoundingClientRect() );
		// The last children of a row that shows several can only reach its end.
		const reach = ( offset: number, range: number ) => Math.sign( offset ) * Math.min( Math.abs( offset ), range );
		const offsets = boxes.map( ( box ) => ( {
			x: Math.abs( scroller.scrollLeft - reach( box.left - boxes[ 0 ]!.left, scroller.scrollWidth - scroller.clientWidth ) ),
			y: Math.abs( scroller.scrollTop - reach( box.top - boxes[ 0 ]!.top, scroller.scrollHeight - scroller.clientHeight ) ),
		} ) );
		const distances = offsets.map( ( { x, y } ) => Math.hypot( x, y ) );
		const nearest = distances.indexOf( Math.min( ...distances ) );
		if ( nearest < 0 ) return -1;
		// Scripts often step by the container's width, so each step leaves out one more gap.
		return offsets[ nearest ]!.x <= boxes[ nearest ]!.width / 4 && offsets[ nearest ]!.y <= boxes[ nearest ]!.height / 4 ? nearest : -1;
	};
	const outsideStates = (): OutsideState[] => current().outside.map( ( element ) => ( {
		hidden: element.hasAttribute( 'hidden' ),
		text: element.childElementCount === 0 ? element.textContent : null,
	} ) );
	const scrolledChildren = () => current().scrollers.map( ( { element } ) => scrolledChild( element ) );
	/** The ordinal of a candidate's fingerprint among those it has shown. */
	const fpId = ( candidateIndex: number, fp: string ) => {
		const seen = current().fpSeen[ candidateIndex ]!;
		const index = seen.indexOf( fp );
		if ( index >= 0 ) return index;
		seen.push( fp );
		return seen.length - 1;
	};
	const outcome = ( status: RawSelectableRecord[ 'status' ], index: number, extra: Partial< RawSelectableRecord > = {} ): RawSelectableRecord => {
		const { root, members, original } = current();
		return {
			status,
			trigger: describeTrigger( members[ index ] ?? members[ 0 ]! ),
			set: { selector: sourceSelector( root ), size: members.length, index },
			...( original ? { restoreSelector: sourceSelector( original ) } : {} ),
			...extra,
		};
	};
	const waitForChoiceState = async ( matches: ( html: string ) => boolean ): Promise< string > => {
		const latency = current().observedChoiceLatencyMs;
		const waitMs = latency ? Math.min( observationWindowMs, latency + options.quietMs ) : 0;
		const observationDeadline = Math.min( now() + waitMs, deadline );
		let html = snapshotGroup();
		while ( ! matches( html ) && now() < observationDeadline ) {
			await wait( Math.min( 100, observationDeadline - now() ) );
			html = snapshotGroup();
		}
		return html;
	};
	const sameChoiceState = ( actual: string, expected: string ) => {
		// Roving-focus runtimes move tabindex with focus, which an
		// activation cannot undo; selection state is what restores.
		const normalize = ( html: string ) =>
			html.replace( / tabindex="[^"]*"/g, '' ).replace( / style="([^"]*)"/g, ( _, value: string ) =>
				` style="${ value.replace( /\s*([:;,])\s*/g, '$1' ).replace( /;$/, '' ) }"`
			);
		return normalize( actual ) === normalize( expected );
	};
	/* source actions restore choice groups; cloned markup cannot restore listeners or closure state */
	const restoreChoiceGroup = async (): Promise< boolean > => {
		const group = current();
		const initial = group.initialGroupHtml;
		const restored = ( html: string ) => sameChoiceState( html, initial );
		// A reader can scroll a row back without the group, and its listener follows.
		const moved = group.scrollers.filter( ( { element, left, top } ) => element.scrollLeft !== left || element.scrollTop !== top );
		for ( const { element, left, top } of moved ) element.scrollTo( { left, top, behavior: 'instant' } );
		if ( moved.length ) await wait( options.quietMs );
		if ( restored( snapshotGroup() ) ) return true;
		const restoreLimit = Math.min( group.members.length, options.maxMembers );
		if ( group.toggleGroup ) {
			for ( let pass = 0; pass < 2; pass++ ) {
				for ( let index = 0; index < restoreLimit; index++ ) {
					if ( observedSelection( group.members[ index ]! ) === group.initialSelected[ index ] ) continue;
					const before = snapshotGroup();
					const result = await activate( group.members[ index ]! );
					if ( result.ok ) await waitForChoiceState( ( html ) => html !== before );
					if ( ! result.ok && result.navigated ) group.navigated = true;
				}
				if ( restored( snapshotGroup() ) ) return true;
			}
		}
		if ( group.restorationIndex !== undefined && group.restorationIndex < restoreLimit ) {
			const result = await activate( group.members[ group.restorationIndex ]! );
			if ( result.ok && restored( await waitForChoiceState( restored ) ) ) return true;
			if ( ! result.ok && result.navigated ) group.navigated = true;
			group.restorationIndex = undefined;
		}
		if ( group.restorationExhausted ) return false;
		let index = 0;
		for ( ; index < restoreLimit && ! expired(); index++ ) {
			const result = await activate( group.members[ index ]! );
			if ( ! result.ok ) {
				group.restorationError = result.error;
				if ( result.navigated ) group.navigated = true;
				continue;
			}
			if ( restored( await waitForChoiceState( restored ) ) ) {
				group.restorationIndex = index;
				return true;
			}
		}
		if ( index === restoreLimit ) group.restorationExhausted = true;
		group.restorationError ??= 'source actions did not restore the initial choice state';
		return false;
	};
	return Object.assign( probe, {
		controlledPanel, observedSelection, stripUnsafe, snapshotRegion, snapshotChoiceGroup, snapshotGroup, fpId, outcome,
		waitForChoiceState, restoreChoiceGroup, scrolledChild, scrolledChildren, outsideStates,
	} );
}

export type SelectableProbe = ReturnType< typeof extendSelectableProbe >;

/**
 * Find repeated clusters of selectable siblings. Candidacy is broad: ARIA or
 * button semantics, focusability, or a computed `cursor: pointer`.
 * Pointer-only link-card parts (see `isLinkCardPart`) leave their group here,
 * before any drive, and a group left with fewer than two members is dropped.
 * Returns the number of groups, strongest first, kept on the probe.
 */
export function collectSelectableGroups( probe: SelectableProbe ): number {
	const { options, visible, textOf, isChrome, isNavigable } = probe;
	/**
	 * A card grid renders the link outside the styled tile
	 * (`<a href><div style="cursor:pointer">...</div></a>`), so rejecting only
	 * the anchor leaves its descendant qualifying on the pointer cursor alone.
	 * The outermost-wins filter cannot rescue that: the anchor is not a
	 * candidate, so there is nothing for the descendant to lose to.
	 */
	const isInsideNavigable = ( element: Element ) => {
		const anchor = element.closest( 'a[href]' );
		return Boolean( anchor && anchor !== element && isNavigable( anchor ) );
	};
	const isDisclosureTrigger = ( element: Element ) => {
		if ( element.tagName === 'SUMMARY' && element.parentElement?.tagName === 'DETAILS' &&
			element.parentElement.querySelector( ':scope > summary' ) === element ) return true;
		if ( ! element.hasAttribute( 'aria-expanded' ) || ! element.hasAttribute( 'aria-controls' ) ) return false;
		const target = document.getElementById( element.getAttribute( 'aria-controls' ) || '' );
		return Boolean( target && target.getAttribute( 'role' ) === 'region' );
	};
	const isPagerControl = ( element: Element ) =>
		Boolean( element.closest( '[data-blocks-engine-capture-gallery-capture-width]' ) );
	const isExplicitContainer = ( element: Element ) => {
		const role = ( element.getAttribute( 'role' ) || '' ).toLowerCase();
		return [ 'tablist', 'radiogroup', 'listbox', 'list', 'menu', 'toolbar', 'grid', 'tree' ].includes( role );
	};
	const looksSelectable = ( element: Element ): boolean => {
		if ( element === document.documentElement || element === document.body ) return false;
		if ( options.skip !== undefined && element.matches( options.skip ) ) return false;
		if ( ! visible( element ) ) return false;
		if ( element.closest( '[role="region"].wixui-slideshow' ) &&
			/^(?:previous|next)$/i.test( ( element.getAttribute( 'aria-label' ) || textOf( element ) ).trim() ) ) return false;
		if ( element.getAttribute( 'aria-disabled' ) === 'true' || element.hasAttribute( 'disabled' ) ) return false;
		if ( isNavigable( element ) ) return false;
		if ( isInsideNavigable( element ) ) return false;
		if ( element.hasAttribute( 'aria-haspopup' ) ) return false;
		if ( isDisclosureTrigger( element ) ) return false;
		// A composite widget (a tablist, radiogroup, ...) is the group of
		// its members, never a member itself. Roving-focus runtimes give it
		// tabindex="0", which would otherwise make it a selectable that
		// outermost-wins then prefers over every member it contains.
		if ( isExplicitContainer( element ) ) return false;
		// Cursor is inherited by a control's icon/label. Excluding the
		// popup/disclosure trigger itself must also exclude its descendants:
		// clicking them bubbles to the same control, not an independent set.
		for ( let parent = element.parentElement; parent; parent = parent.parentElement ) {
			if ( parent.hasAttribute( 'aria-haspopup' ) || isDisclosureTrigger( parent ) ) return false;
		}
		if ( isPagerControl( element ) ) return false;
		if ( isChrome( element ) ) return false;
		const tag = element.tagName.toLowerCase();
		// A frame is focusable by default, but a reader's click lands in
		// the embedded document; the parent never observes it as a choice.
		if ( [ 'input', 'textarea', 'select', 'option', 'script', 'style', 'link', 'meta', 'iframe' ].includes( tag ) ) return false;
		const role = ( element.getAttribute( 'role' ) || '' ).toLowerCase();
		if ( [ 'tab', 'option', 'radio', 'button', 'menuitem', 'menuitemradio' ].includes( role ) ) return true;
		if ( tag === 'button' ) {
			const type = ( element.getAttribute( 'type' ) || 'submit' ).toLowerCase();
			if ( type === 'submit' && element.closest( 'form' ) ) return false;
			return true;
		}
		if ( element.hasAttribute( 'aria-selected' ) || element.hasAttribute( 'aria-pressed' ) ) return true;
		if ( ( element as HTMLElement ).tabIndex >= 0 && tag !== 'a' ) return true;
		if ( getComputedStyle( element ).cursor !== 'pointer' ) return false;
		// A passive pointer wrapper around one link is navigation, just like
		// a pointer descendant inside that link. Explicit selectable semantics
		// above still win; mixed controls/content remain probe candidates.
		// The link's own focus attributes are the link's, not another control's.
		const links = Array.from( element.querySelectorAll( 'a[href]' ) );
		if ( links.length === 1 && isNavigable( links[ 0 ]! ) &&
			textOf( element ) === textOf( links[ 0 ]! ) &&
			! Array.from( element.querySelectorAll( 'button,input,select,textarea,[role],[tabindex],[aria-selected],[aria-pressed],[onclick]' ) )
				.some( ( control ) => control !== links[ 0 ] ) &&
			! element.hasAttribute( 'onclick' ) ) return false;
		return true;
	};
	const signature = ( element: Element ) =>
		`${ element.tagName.toLowerCase() }|${ ( element.getAttribute( 'role' ) || '' ).toLowerCase() }`;
	const isPageRoot = ( element: Element | null ) => {
		if ( ! element ) return true;
		const tag = element.tagName.toLowerCase();
		if ( [ 'html', 'body', 'main' ].includes( tag ) ) return true;
		const role = ( element.getAttribute( 'role' ) || '' ).toLowerCase();
		return [ 'main', 'document' ].includes( role );
	};
	/** Selectable by declared semantics, not only by a pointer cursor. */
	const isExplicitSelectable = ( element: Element ) => {
		const role = ( element.getAttribute( 'role' ) || '' ).toLowerCase();
		return [ 'tab', 'option', 'radio', 'button', 'menuitem', 'menuitemradio' ].includes( role ) ||
			element.tagName === 'BUTTON' ||
			element.hasAttribute( 'aria-selected' ) || element.hasAttribute( 'aria-pressed' ) ||
			( ( element as HTMLElement ).tabIndex >= 0 && element.tagName !== 'A' );
	};
	const HEADING = 'h1,h2,h3,h4,h5,h6,[role="heading"]';
	/** Destinations of the navigable links that carry a heading inside `node`. */
	const titleLinks = ( node: Element ) => new Set( Array.from( node.querySelectorAll( 'a[href]' ) )
		.filter( ( link ) => {
			if ( ! isNavigable( link ) ) return false;
			if ( link.querySelector( HEADING ) ) return true;
			const heading = link.closest( HEADING );
			return Boolean( heading && node.contains( heading ) );
		} )
		.map( ( link ) => ( link as HTMLAnchorElement ).href ) );
	/**
	 * Whether a member belongs to a titled link card inside the group: its
	 * nearest ancestor-or-self, up to and including the group root, that holds
	 * a title link holds exactly one title destination.
	 */
	const inTitledLinkCard = ( member: Element, root: Element ): boolean => {
		for ( let node: Element | null = member; node; node = node.parentElement ) {
			const destinations = titleLinks( node );
			if ( destinations.size > 0 ) return destinations.size === 1;
			if ( node === root ) break;
		}
		return false;
	};
	/**
	 * A link-card part: a member that qualified on the pointer cursor alone
	 * and belongs to a card whose heading links to one page. That covers a
	 * list of post cards (each member is a card) and a tile whose image and
	 * caption are separate pointer parts (the group root is the card). A
	 * reader activating such a card goes to its page; nothing outside it
	 * changes, so driving it can only spend observation windows. A picker
	 * zone without a title link stays a member, including one inside an
	 * article whose permalink title sits outside the picker's group root.
	 */
	const isLinkCardPart = ( member: Element, root: Element ) =>
		! isExplicitSelectable( member ) && inTitledLinkCard( member, root );
	const isStrong = ( root: Element, members: Element[] ) =>
		isExplicitContainer( root ) ||
		members.every( ( member ) => ( member.getAttribute( 'role' ) || '' ).toLowerCase() === 'tab' ) ||
		members.some( ( member ) => member.hasAttribute( 'aria-selected' ) );
	const semantic = Array.from( document.querySelectorAll(
		'button, [role="button"], [role="tab"], [role="option"], [role="radio"], [role="menuitem"], [role="menuitemradio"], [aria-selected], [aria-pressed], [tabindex]:not([tabindex="-1"])'
	) );
	const seen = new Set( semantic );
	let extra = 0;
	let scanned = 0;
	for ( const element of Array.from( document.querySelectorAll( 'body *' ) ) ) {
		if ( scanned++ >= options.maxCandidateScan ) break;
		if ( extra >= options.maxPointerCandidates ) break;
		if ( seen.has( element ) ) continue;
		if ( ! looksSelectable( element ) ) continue;
		seen.add( element );
		extra++;
	}
	const unique = [ ...seen ].filter( looksSelectable );
	const selectables = unique.filter( ( element ) => ! unique.some( ( other ) => other !== element && other.contains( element ) ) );
	const documentOrder = ( a: Element, b: Element ) =>
		a.compareDocumentPosition( b ) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
	const assigned = new Set< Element >();
	const groups: Array< { root: Element; members: Element[] } > = [];
	for ( const element of selectables ) {
		if ( assigned.has( element ) ) continue;
		let found: { root: Element; members: Element[] } | null = null;
		for ( let node = element.parentElement; node && ! isPageRoot( node ); node = node.parentElement ) {
			const peers = selectables.filter( ( candidate ) => node!.contains( candidate ) && signature( candidate ) === signature( element ) );
			if ( peers.length >= 2 ) {
				found = { root: node, members: peers };
				break;
			}
		}
		if ( ! found ) continue;
		for ( const member of found.members ) assigned.add( member );
		// Link-card parts leave the group. What remains is a group only when
		// two members are left; a lone straggler beside a card list is not.
		const members = found.members.filter( ( member ) => ! isLinkCardPart( member, found!.root ) );
		if ( members.length < 2 ) continue;
		members.sort( documentOrder );
		groups.push( { root: found.root, members } );
	}
	groups.sort( ( a, b ) => {
		const strong = Number( isStrong( b.root, b.members ) ) - Number( isStrong( a.root, a.members ) );
		if ( strong !== 0 ) return strong;
		return documentOrder( a.members[ 0 ]!, b.members[ 0 ]! );
	} );
	probe.groups = groups;
	return groups.length;
}

/**
 * Whether every member of a group still resolves to exactly itself by its
 * selector inside the root, and each member's selection evidence.
 */
export function readSelectableGroup( probe: SelectableProbe, index: number ): { unique: boolean; selection: SelectionFact[] } {
	const { root, members } = probe.groups[ index ]!;
	const unique = ! members.some( ( member ) => {
		const selector = probe.sourceSelector( member );
		try { return document.querySelectorAll( selector ).length !== 1 || ! root.contains( document.querySelector( selector ) ); }
		catch { return true; }
	} );
	return {
		unique,
		selection: members.map( ( member ) => ( {
			flagged: member.getAttribute( 'aria-selected' ) === 'true' ||
				member.getAttribute( 'aria-pressed' ) === 'true' ||
				member.getAttribute( 'aria-current' ) === 'true',
			className: member.getAttribute( 'class' ) || '',
		} ) ),
	};
}

/**
 * Start driving a group: find the outside region candidates and read the
 * initial state every later observation is compared against.
 */
export function beginSelectableGroup( probe: SelectableProbe, { index, original }: { index: number; original?: number } ):
	| { expired: RawSelectableRecord }
	| { memberCount: number; toggleGroup: boolean; sameMemberParent: boolean; initialSelected: Array< boolean | null >; initialTextLengths: number[] } {
	const { root, members } = probe.groups[ index ]!;
	const { isChrome, visible, visibleTextOf, fingerprint, observedSelection, snapshotChoiceGroup } = probe;
	const candidates: Element[] = [];
	let scope: Element = root;
	let node: Element | null = root;
	for ( let depth = 0; depth < 8 && node && node !== document.body; depth++ ) {
		for ( const child of Array.from( node.children ) ) {
			if ( child === root || root.contains( child ) || child.contains( root ) ) continue;
			if ( members.some( ( member ) => child.contains( member ) || member.contains( child ) ) ) continue;
			if ( isChrome( child ) ) continue;
			if ( ! visible( child ) ) continue;
			candidates.push( child );
		}
		scope = node;
		node = node.parentElement;
	}
	// Includes elements hidden now, which a choice may show.
	const outside = Array.from( scope.querySelectorAll( '*' ) ).filter( ( element ) =>
		! root.contains( element ) && ! element.contains( root ) && ! isChrome( element ) &&
		! element.closest( 'script,style,noscript,iframe,svg' ) );
	const initialFp = candidates.map( fingerprint );
	const scrollers = candidates
		.flatMap( ( candidate ) => [ candidate, ...Array.from( candidate.querySelectorAll( '*' ) ) ] )
		.filter( ( element ) => {
			if ( element.childElementCount < 2 ) return false;
			if ( element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1 ) return false;
			const { overflowX, overflowY } = getComputedStyle( element );
			return [ overflowX, overflowY ].some( ( overflow ) => /^(?:auto|scroll|hidden)$/.test( overflow ) );
		} )
		.map( ( element ) => ( { element, left: element.scrollLeft, top: element.scrollTop, child: probe.scrolledChild( element ) } ) );
	probe.group = {
		root, members, candidates, initialFp,
		...( original !== undefined ? { original: members[ original ] } : {} ),
		fpSeen: initialFp.map( ( fp ) => [ fp ] ),
		initialHtml: [], toggleGroup: false, initialGroupHtml: '', initialSelected: [],
		observations: [], navigated: false, restorationExhausted: false, transitions: new Map(), scrollers, scrolled: new Map(),
		outside, outsideStates: new Map(), unstableOutside: new Set(), regionIdx: -1,
	};
	if ( probe.expired() ) return { expired: probe.outcome( 'no-dialog', 0, { error: 'time budget spent' } ) };
	const group = probe.group;
	const initialTexts = candidates.map( visibleTextOf );
	group.initialHtml = candidates.map( ( candidate ) => candidate.innerHTML );
	group.toggleGroup = members.every( ( member ) => member.hasAttribute( 'aria-pressed' ) );
	group.initialGroupHtml = snapshotChoiceGroup( root, members );
	group.initialSelected = members.map( observedSelection );
	return {
		memberCount: members.length,
		toggleGroup: group.toggleGroup,
		sameMemberParent: members.every( ( member ) => member.parentElement === members[ 0 ]?.parentElement ),
		initialSelected: group.initialSelected,
		initialTextLengths: initialTexts.map( ( text ) => text.length ),
	};
}

/**
 * Discovery: restore the group, activate one member and watch the group and
 * every region candidate for a bounded observation window.
 */
export async function probeSelectableMember( probe: SelectableProbe, index: number ): Promise< MemberProbeFact > {
	if ( probe.expired() ) return { kind: 'expired' };
	const group = probe.group!;
	const { candidates, initialFp, members } = group;
	const { activate, fingerprint, visibleTextOf, observedSelection, snapshotGroup, wait, now, deadline, fpId } = probe;
	if ( ! ( await probe.restoreChoiceGroup() ) ) return { kind: 'restore-failed', error: group.restorationError };
	const beforeActivation = snapshotGroup();
	const result = await activate( members[ index ]! );
	const activationReturnedAt = now();
	if ( ! result.ok ) {
		if ( result.navigated ) group.navigated = true;
		return { kind: 'failed', error: result.error, navigated: Boolean( result.navigated ) };
	}
	// Re-activating the selected member is not expected to change anything,
	// and a member that opened another window acted outside this document,
	// so neither burns the observation window.
	const observationDeadline = result.external || observedSelection( members[ index ]! ) === true && group.initialSelected[ index ] === true
		? 0
		: Math.min( deadline, now() + probe.observationWindowMs );
	let groupHtml = snapshotGroup();
	let choiceLatencyMs = groupHtml !== beforeActivation ? 0 : undefined;
	while ( now() < observationDeadline && candidates.every( ( candidate, candidateIndex ) => fingerprint( candidate ) === initialFp[ candidateIndex ] ) ) {
		await wait( 100 );
		groupHtml = snapshotGroup();
		if ( choiceLatencyMs === undefined && groupHtml !== beforeActivation ) choiceLatencyMs = now() - activationReturnedAt;
	}
	if ( choiceLatencyMs !== undefined ) group.observedChoiceLatencyMs = Math.max( group.observedChoiceLatencyMs ?? 0, choiceLatencyMs );
	const fps = candidates.map( fingerprint );
	const texts = candidates.map( visibleTextOf );
	const selected = members.map( observedSelection );
	group.observations.push( { fps, groupHtml, selected } );
	const scrolled = probe.scrolledChildren();
	group.scrolled.set( index, scrolled );
	group.outsideStates.set( index, probe.outsideStates() );
	return {
		kind: 'observed',
		external: result.external,
		watched: observationDeadline !== 0,
		groupChanged: groupHtml !== group.initialGroupHtml ||
			scrolled.some( ( child, scrollerIndex ) => child >= 0 && child !== group.scrollers[ scrollerIndex ]!.child ),
		fps: fps.map( ( fp, candidateIndex ) => fpId( candidateIndex, fp ) ),
		textLengths: texts.map( ( text ) => text.length ),
		selected,
	};
}

/** Whether discovery or restoration navigated, and whether members share a parent. */
export function readSelectableDiscovery( probe: SelectableProbe ): { navigated: boolean; sameMemberParent: boolean } {
	const { members, navigated } = probe.group!;
	return { navigated, sameMemberParent: members.every( ( member ) => member.parentElement === members[ 0 ]?.parentElement ) };
}

/** One outcome record for the current group, described as the page is now. */
export function selectableOutcome( probe: SelectableProbe, { status, index, error }: { status: RawSelectableRecord[ 'status' ]; index: number; error: string } ): RawSelectableRecord {
	return probe.outcome( status, index, { error } );
}

/**
 * Begin a choice-group capture: describe the group and its choices, and
 * record the transitions discovery already observed, up to `drivenCount`.
 */
export function startChoiceCapture( probe: SelectableProbe, drivenCount: number ): RawSelectableRecord[] {
	const group = probe.group!;
	const { root, members } = group;
	const { sourceSelector, textOf, outcome } = probe;
	const describeChoice = ( element: Element, index: number ) => ( {
		index,
		selector: sourceSelector( element ),
		tag: element.tagName.toLowerCase(),
		...( element.id ? { id: element.id } : {} ),
		...( element.getAttribute( 'role' ) ? { role: element.getAttribute( 'role' )! } : {} ),
		...( ( element.getAttribute( 'aria-label' ) || textOf( element ) ).trim()
			? { label: ( element.getAttribute( 'aria-label' ) || textOf( element ) ).replace( /\s+/g, ' ' ).trim().slice( 0, 80 ) }
			: {} ),
		value: element.hasAttribute( 'value' ) ? element.getAttribute( 'value' ) : null,
	} );
	let label: Element | null = null;
	const labelledBy = root.getAttribute( 'aria-labelledby' );
	if ( labelledBy ) label = document.getElementById( labelledBy.split( /\s+/ )[ 0 ] || '' );
	for ( let parent = root.parentElement; ! label && parent; parent = parent.parentElement ) {
		const siblings = Array.from( parent.children );
		const rootIndex = siblings.indexOf( root );
		if ( rootIndex >= 0 ) {
			label = siblings.slice( 0, rootIndex ).reverse().find( ( sibling ) => [ 'LABEL', 'LEGEND' ].includes( sibling.tagName ) ) ?? null;
		}
		if ( parent.tagName === 'FIELDSET' ) label ??= parent.querySelector( ':scope > legend' );
		if ( parent === document.body ) break;
	}
	group.choiceMetadata = {
		group: {
			selector: sourceSelector( root ),
			tag: root.tagName.toLowerCase(),
			...( root.id ? { id: root.id } : {} ),
			...( root.getAttribute( 'aria-label' ) ? { label: root.getAttribute( 'aria-label' )! } : {} ),
			...( label ? { label: textOf( label ), labelSelector: sourceSelector( label ) } : {} ),
			...( root.closest( 'form' ) ? { formSelector: sourceSelector( root.closest( 'form' )! ) } : {} ),
		},
		choices: members.map( describeChoice ),
	};
	const records: RawSelectableRecord[] = [];
	for ( let index = 0; index < Math.min( group.observations.length, drivenCount ); index++ ) {
		const observation = group.observations[ index ]!;
		group.transitions.set( index, observation.groupHtml );
		records.push( outcome( 'captured', index, {
			choiceGroup: {
				...group.choiceMetadata,
				transition: { selectedIndex: index, selected: observation.selected, html: observation.groupHtml },
				replay: 'activation-determined',
				restoration: 'unverified',
				coverage: 'partial',
			},
		} ) );
	}
	return records;
}

/** Restore the group, then activate one member and record the state it leaves. */
export async function driveChoiceMember( probe: SelectableProbe, index: number ): Promise<
	| { kind: 'expired' }
	| { kind: 'restore-failed'; error?: string }
	| { kind: 'failed'; record: RawSelectableRecord }
	| { kind: 'captured'; record: RawSelectableRecord }
> {
	if ( probe.expired() ) return { kind: 'expired' };
	const group = probe.group!;
	if ( ! ( await probe.restoreChoiceGroup() ) ) return { kind: 'restore-failed', error: group.restorationError };
	const before = probe.snapshotGroup();
	const result = await probe.activate( group.members[ index ]! );
	if ( ! result.ok ) {
		if ( result.navigated ) group.navigated = true;
		return { kind: 'failed', record: probe.outcome( 'click-failed', index, { error: result.error } ) };
	}
	const after = await probe.waitForChoiceState( ( html ) => html !== before );
	const selected = group.members.map( probe.observedSelection );
	group.transitions.set( index, after );
	group.scrolled.set( index, probe.scrolledChildren() );
	group.outsideStates.set( index, probe.outsideStates() );
	return {
		kind: 'captured',
		record: probe.outcome( 'captured', index, {
			choiceGroup: {
				...group.choiceMetadata!,
				transition: { selectedIndex: index, selected, html: after },
				replay: 'activation-determined',
				restoration: 'unverified',
				coverage: 'partial',
			},
		} ),
	};
}

/**
 * Restore the group and replay one activation history, checking that every
 * activation reproduces the transition captured for its member.
 */
export async function replayChoiceHistory( probe: SelectableProbe, history: number[] ): Promise< HistoryReplayFact > {
	const group = probe.group!;
	if ( ! ( await probe.restoreChoiceGroup() ) ) return { kind: 'restore-failed', error: group.restorationError };
	for ( const index of history ) {
		const result = await probe.activate( group.members[ index ]! );
		if ( ! result.ok ) return { kind: 'activation-failed', error: result.error };
		const expected = group.transitions.get( index );
		if ( await probe.waitForChoiceState( ( html ) => html === expected ) !== expected ) return { kind: 'history-dependent' };
		// A row that also moves on its own is not driven by the group.
		const scrolled = group.scrolled.get( index )!;
		probe.scrolledChildren().forEach( ( child, scrollerIndex ) => { if ( child !== scrolled[ scrollerIndex ] ) scrolled[ scrollerIndex ] = -1; } );
		// Neither is an element that changes on its own, such as a clock.
		const outside = group.outsideStates.get( index )!;
		probe.outsideStates().forEach( ( { hidden, text }, outsideIndex ) => {
			if ( hidden !== outside[ outsideIndex ]!.hidden || text !== outside[ outsideIndex ]!.text ) group.unstableOutside.add( outsideIndex );
		} );
	}
	return { kind: 'ok' };
}

/**
 * Put the choice group back, name the container its members scroll and the
 * outside elements they hide, show or relabel, and
 * describe the fallback failure record. `inert`: no member changed anything.
 */
export async function finishChoiceGroup( probe: SelectableProbe ): Promise< {
	restored: boolean;
	fallback: RawSelectableRecord;
	inert: boolean;
	scroller?: NonNullable< RawSelectableRecord[ 'choiceGroup' ] >[ 'scroller' ];
	effects: ChoiceEffect[];
} > {
	const restored = await probe.restoreChoiceGroup();
	const { members, scrollers, scrolled, transitions, initialGroupHtml, outside, outsideStates, unstableOutside } = probe.group!;
	const scroller = scrollers
		.map( ( { element }, scrollerIndex ) => ( {
			selector: probe.sourceSelector( element ),
			tag: element.tagName.toLowerCase(),
			children: members.map( ( _, index ) => scrolled.get( index )?.[ scrollerIndex ] ?? -1 ),
		} ) )
		.find( ( { children } ) => ! children.includes( -1 ) && new Set( children ).size > 1 );
	const complete = members.every( ( _, index ) => outsideStates.has( index ) );
	const effects = ! complete ? [] : outside.flatMap( ( element, outsideIndex ): ChoiceEffect[] => {
		if ( unstableOutside.has( outsideIndex ) || ! element.isConnected ) return [];
		const states = members.map( ( _, index ) => outsideStates.get( index )![ outsideIndex ]! );
		const hidden = states.map( ( state ) => state.hidden );
		const text = states.map( ( state ) => state.text ).filter( ( value ) => value !== null );
		const hides = new Set( hidden ).size > 1;
		const relabels = text.length === states.length && new Set( text ).size > 1;
		return hides || relabels
			? [ { selector: probe.sourceSelector( element ), tag: element.tagName.toLowerCase(), ...( hides ? { hidden } : {} ), ...( relabels ? { text } : {} ) } ]
			: [];
	} );
	const inert = ! scroller && effects.length === 0 && [ ...transitions.values() ].every( ( html ) => html === initialGroupHtml );
	const fallback = probe.outcome( 'click-failed', 0 );
	probe.group!.root.removeAttribute( 'data-lib-selectable-region' );
	return { restored, fallback, inert, effects, ...( scroller ? { scroller } : {} ) };
}

/** Mark the confirmed shared region so later reads find its live element. */
export function startSharedRegion( probe: SelectableProbe, regionIdx: number ): void {
	const group = probe.group!;
	group.regionIdx = regionIdx;
	group.region = group.candidates[ regionIdx ]!;
	group.region.setAttribute( 'data-lib-selectable-region', 'true' );
}

/**
 * Activate one member and watch the shared region (or the member's
 * controlled panel) for a change within the observation window.
 */
export async function activateRegionMember( probe: SelectableProbe, index: number ): Promise<
	| { kind: 'expired' }
	| { kind: 'failed'; record: RawSelectableRecord; navigated: boolean }
	| { kind: 'activated'; changed: boolean; wasSelected: boolean }
> {
	if ( probe.expired() ) return { kind: 'expired' };
	const group = probe.group!;
	const { fingerprint, controlledPanel, wait, now, deadline } = probe;
	const member = group.members[ index ]!;
	const liveRegion = document.querySelector( '[data-lib-selectable-region]' ) ?? group.region!;
	const before = fingerprint( liveRegion );
	const wasSelected =
		member.getAttribute( 'aria-selected' ) === 'true' ||
		member.getAttribute( 'aria-pressed' ) === 'true' ||
		member === group.original;
	const result = await probe.activate( member );
	if ( ! result.ok ) {
		if ( result.navigated ) group.navigated = true;
		return { kind: 'failed', record: probe.outcome( 'click-failed', index, { error: result.error } ), navigated: Boolean( result.navigated ) };
	}
	const resolveRegion = () => controlledPanel( member ) ?? document.querySelector( '[data-lib-selectable-region]' ) ?? liveRegion;
	let afterRegion = resolveRegion();
	let after = fingerprint( afterRegion );
	const changeDeadline = Math.min( deadline, now() + probe.observationWindowMs );
	while ( after === before && ! wasSelected && now() < changeDeadline ) {
		await wait( 100 );
		afterRegion = resolveRegion();
		after = fingerprint( afterRegion );
	}
	group.afterRegion = afterRegion;
	return { kind: 'activated', changed: after !== before, wasSelected };
}

/** Record the region a member left: its revealed snapshot, or that it did not change. */
export async function recordRegionMember( probe: SelectableProbe, { index, captured }: { index: number; captured: boolean } ): Promise< RawSelectableRecord > {
	const group = probe.group!;
	const afterRegion = group.afterRegion!;
	const { describeRegion, outcome } = probe;
	if ( ! captured ) {
		return outcome( 'no-dialog', index, { region: describeRegion( afterRegion ), error: 'member did not change the shared region' } );
	}
	await probe.revealEntrances( afterRegion );
	// A controlled panel is a different element per member; the shared
	// region stays the one the set was confirmed against.
	return outcome( 'captured', index, {
		region: describeRegion( probe.controlledPanel( group.members[ index ]! ) ? group.region! : afterRegion, probe.snapshotRegion( afterRegion ) ),
	} );
}

/** Reselect the original member, or put the region's markup back. */
export async function finishSharedRegion( probe: SelectableProbe ): Promise< void > {
	const group = probe.group!;
	const restoreTarget = document.querySelector( '[data-lib-selectable-region]' ) ?? group.region!;
	if ( group.original && ! probe.expired() ) await probe.activate( group.original );
	else restoreTarget.innerHTML = group.initialHtml[ group.regionIdx ]!;
	restoreTarget.removeAttribute( 'data-lib-selectable-region' );
}
