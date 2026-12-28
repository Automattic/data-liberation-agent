/**
 * In-page collectors for stepped flows (see `stepped-flow-capture.ts`). Each is
 * self-contained, runs through `page.evaluate` and returns plain facts. They
 * read structure and state only: never wording, class names or a framework.
 */

/** Something a visitor answers with. */
export interface FlowControl {
	selector: string;
	/** Controls of one group are alternatives; every group is answered. */
	group: string;
	groupLabel?: string;
	label: string;
	/** `choice` is one of its group's alternatives; `check` is ticked by itself. */
	kind: 'choice' | 'check' | 'select' | 'field';
	type: string;
	name?: string;
	value?: string;
	required?: true;
	/** The authored `pattern`, or digits where only a numeric keyboard is offered. */
	pattern?: string;
	options?: string[];
	answered: boolean;
}
export interface FlowButton { selector: string; label: string; enabled: boolean; submit: boolean }
export interface FlowFacts {
	headings: string[];
	text: string;
	html: string;
	controls: FlowControl[];
	buttons: FlowButton[];
	/** Lists of plain buttons read as the answers, because nothing else in the region is one. */
	choiceLists: string[];
}

export interface ReadFlowArgs {
	region: string;
	skip?: string;
	/** Lists already known to hold button answers: read as such though no button waits for one. */
	choiceLists?: string[];
	withHtml?: boolean;
}

/** Read one region's visible answers, buttons and headings; null when it is not rendered. */
export function readFlowRegion( { region, skip, choiceLists = [], withHtml }: ReadFlowArgs ): FlowFacts | null {
	const root = document.querySelector( region );
	if ( ! root ) return null;
	const clean = ( value: string | null | undefined ) => ( value ?? '' ).replace( /\s+/g, ' ' ).trim();
	const selector = ( element: Element ) => window.__dlaPage.selectorPath( element, { stop: document.body, prefix: 'body > ', id: 'unique-target' } );
	const painted = ( element: Element ) => {
		const box = element.getBoundingClientRect();
		return box.width > 0 && box.height > 0 && element.checkVisibility( { visibilityProperty: true } );
	};
	const labelsOf = ( element: Element ) => Array.from( ( element as HTMLInputElement ).labels ?? [] );
	// A native choice is often hidden behind the label that stands for it.
	const shown = ( element: Element ) => ! element.closest( '[hidden],[inert],[aria-hidden="true"]' ) && ( painted( element ) || labelsOf( element ).some( painted ) );
	const named = ( element: Element ): string => clean( element.getAttribute( 'aria-label' ) )
		|| clean( ( element.getAttribute( 'aria-labelledby' ) ?? '' ).split( /\s+/ ).map( id => id && document.getElementById( id )?.textContent ).join( ' ' ) );
	const labelOf = ( element: Element ): string => {
		const own = named( element );
		if ( own ) return own;
		for ( const label of labelsOf( element ) ) {
			const copy = label.cloneNode( true ) as Element;
			copy.querySelectorAll( 'input,select,textarea' ).forEach( node => node.remove() );
			if ( clean( copy.textContent ) ) return clean( copy.textContent );
		}
		if ( element instanceof HTMLInputElement && /^(?:button|submit|reset)$/.test( element.type ) ) return clean( element.value );
		if ( element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ) return clean( element.placeholder );
		return element instanceof HTMLSelectElement ? '' : clean( element.textContent ).slice( 0, 300 );
	};
	const disabled = ( element: Element ) => element.matches( ':disabled' ) || element.getAttribute( 'aria-disabled' ) === 'true';
	// A page region is read without the site's own chrome around it.
	const landmark = 'header,footer,nav,[role="banner"],[role="contentinfo"],[role="navigation"]';
	const usable = ( element: Element ) => ! ( skip && element.closest( skip ) ) && ( ! element.closest( landmark ) || Boolean( root.closest( landmark ) ) || Boolean( element.closest( 'form' ) ) );
	const within = ( query: string ) => Array.from( root.querySelectorAll( query ) ).filter( element => usable( element ) && shown( element ) );

	const controls: FlowControl[] = [];
	for ( const element of within( 'input,select,textarea,[role="radio"],[role="checkbox"]' ) ) {
		if ( disabled( element ) ) continue;
		const native = element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement;
		const type = element instanceof HTMLSelectElement ? 'select' : element instanceof HTMLTextAreaElement ? 'textarea' : native ? ( element as HTMLInputElement ).type : element.getAttribute( 'role' )!;
		if ( /^(?:hidden|button|submit|reset|image|file|password)$/.test( type ) ) continue;
		const name = native ? ( element as HTMLInputElement ).name : '';
		const owner = element.closest( 'fieldset,[role="radiogroup"],[role="group"]' );
		const choice = type === 'radio';
		const path = selector( element );
		const groupLabel = owner && root.contains( owner ) ? named( owner ) || clean( owner.querySelector( ':scope > legend' )?.textContent ) : '';
		const value = native && ( choice || type === 'checkbox' ) ? ( element as HTMLInputElement ).value : element.getAttribute( 'data-value' );
		controls.push( {
			selector: path,
			group: ! choice ? path : name ? `name:${ name }` : `owner:${ selector( element.closest( '[role="radiogroup"]' ) ?? element.parentElement! ) }`,
			...( groupLabel ? { groupLabel } : {} ),
			label: labelOf( element ), kind: choice ? 'choice' : type === 'checkbox' ? 'check' : type === 'select' ? 'select' : 'field', type,
			...( name ? { name } : {} ),
			...( value && value !== 'on' ? { value } : {} ),
			...( native && ( element as HTMLInputElement ).required || element.getAttribute( 'aria-required' ) === 'true' ? { required: true as const } : {} ),
			...( element instanceof HTMLInputElement && element.pattern ? { pattern: element.pattern } : /^(?:numeric|decimal)$/.test( element.getAttribute( 'inputmode' ) ?? '' ) ? { pattern: '[0-9]+' } : {} ),
			...( element instanceof HTMLSelectElement ? { options: Array.from( element.options ).map( option => clean( option.textContent ) ) } : {} ),
			answered: native && ! choice && type !== 'checkbox' ? Boolean( ( element as HTMLInputElement ).value )
				: native ? ( element as HTMLInputElement ).checked : element.getAttribute( 'aria-checked' ) === 'true',
		} );
	}
	let pressable = within( 'button,[role="button"],input[type="button"],input[type="submit"]' ).filter( element => ! element.matches( '[role="radio"],[role="checkbox"],[role="tab"],[type="reset"]' ) );
	const choices: Element[] = [], lists: string[] = [];
	const waiting = pressable.some( disabled );
	if ( ! controls.length && ( choiceLists.length || waiting ) ) {
		// Plain buttons as answers: repeated siblings beside a button that waits for one.
		const parents = new Map< Element, Element[] >();
		for ( const element of pressable ) {
			if ( disabled( element ) || ( element as HTMLButtonElement ).form && ( element as HTMLButtonElement ).type === 'submit' ) continue;
			const parent = element.parentElement!;
			const list = parent.childElementCount === 1 && parent !== root ? parent.parentElement! : parent;
			parents.set( list, [ ...( parents.get( list ) ?? [] ), element ] );
		}
		for ( const [ list, members ] of parents ) {
			const path = selector( list );
			if ( members.length < 2 || ! waiting && ! choiceLists.includes( path ) ) continue;
			choices.push( ...members );
			lists.push( path );
			for ( const element of members ) controls.push( {
				selector: selector( element ), group: `buttons:${ path }`, label: labelOf( element ), kind: 'choice', type: 'button',
				answered: element.getAttribute( 'aria-pressed' ) === 'true' || ! waiting,
			} );
		}
		pressable = pressable.filter( element => ! choices.includes( element ) );
	}
	let html = '';
	if ( withHtml ) {
		const clone = root.cloneNode( true ) as Element;
		clone.querySelectorAll( 'script,style,noscript,iframe' ).forEach( node => node.remove() );
		for ( const node of [ clone, ...Array.from( clone.querySelectorAll( '*' ) ) ] ) {
			for ( const attribute of Array.from( node.attributes ) ) if ( /^on/i.test( attribute.name ) ) node.removeAttribute( attribute.name );
		}
		html = clone.outerHTML;
	}
	return {
		headings: within( 'h1,h2,h3,h4,h5,h6,legend,[role="heading"]' ).map( heading => clean( heading.textContent ) ).filter( Boolean ),
		text: clean( ( root as HTMLElement ).innerText ),
		html, controls, choiceLists: lists,
		buttons: pressable.map( element => ( {
			selector: selector( element ), label: labelOf( element ), enabled: ! disabled( element ),
			// A submit control outside any form cannot submit one.
			submit: Boolean( ( element as HTMLButtonElement ).form ) && ( element as HTMLButtonElement ).type === 'submit',
		} ) ),
	};
}

/**
 * Regions at rest that could be a flow's first step: the form of an answer, or
 * its nearest ancestor holding a button that does not submit. Reads only.
 */
export function collectFlowRegions( { skip, limit }: { skip?: string; limit: number } ): string[] {
	const selector = ( element: Element ) => window.__dlaPage.selectorPath( element, { stop: document.body, prefix: 'body > ', id: 'unique-target' } );
	const submits = ( element: Element ) => Boolean( ( element as HTMLButtonElement ).form ) && ( element as HTMLButtonElement ).type === 'submit';
	const waits = ( element: Element ) => element.matches( ':disabled' ) || element.getAttribute( 'aria-disabled' ) === 'true';
	const answers = 'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="search"]),select,textarea,[role="radio"],[role="checkbox"]';
	const buttons = 'button:not([role="radio"]):not([role="checkbox"]):not([role="tab"]),[role="button"],input[type="button"]';
	const ranked = new Map< Element, number >();
	const waiting = Array.from( document.querySelectorAll( buttons ) ).filter( button => waits( button ) && ! submits( button ) );
	for ( const seed of [ ...Array.from( document.querySelectorAll( answers ) ).slice( 0, 400 ), ...waiting.slice( 0, 40 ) ] ) {
		if ( skip && seed.closest( skip ) || seed.closest( 'header,footer,nav' ) && ! seed.closest( 'form' ) ) continue;
		const isWaiting = waiting.includes( seed );
		let region: Element | null = seed.closest( 'form' ) ?? seed.parentElement;
		while ( region && region !== document.body && ! region.matches( 'form' ) ) {
			const pressable = Array.from( region.querySelectorAll( buttons ) ).filter( button => ! submits( button ) );
			// A waiting button's region also holds the buttons that answer it.
			if ( isWaiting ? region.querySelector( answers ) || pressable.filter( button => ! waits( button ) ).length > 1 : pressable.length ) break;
			region = region.parentElement;
		}
		if ( ! region || region === document.body || ! region.checkVisibility( { visibilityProperty: true } ) ) continue;
		const pressable = Array.from( region.querySelectorAll( buttons ) ).filter( button => ! submits( button ) );
		if ( ! pressable.length ) continue;
		ranked.set( region, pressable.some( waits ) ? 2 : region.matches( 'form' ) ? 1 : 0 );
	}
	return [ ...ranked ].sort( ( a, b ) => b[ 1 ] - a[ 1 ] ).slice( 0, limit ).map( ( [ region ] ) => selector( region ) );
}

/** Operate one control as a visitor would; false when it is gone. */
export function operateFlowControl( { selector, fill, option }: { selector: string; fill?: string; option?: number } ): boolean {
	const element = document.querySelector< HTMLElement >( selector );
	if ( ! element ) return false;
	if ( fill === undefined && option === undefined ) { element.click(); return true; }
	element.focus();
	if ( element instanceof HTMLSelectElement ) element.selectedIndex = option!;
	else {
		// The prototype's setter, so a framework tracking the instance sees a change.
		const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
		Object.getOwnPropertyDescriptor( prototype, 'value' )!.set!.call( element, fill );
	}
	element.dispatchEvent( new Event( 'input', { bubbles: true } ) );
	element.dispatchEvent( new Event( 'change', { bubbles: true } ) );
	element.blur();
	return true;
}

/** Remember a region and its ancestors, so what replaced the region can be found. */
export function holdFlowRegion( region: string ): void {
	const chain: Element[] = [];
	for ( let node = document.querySelector( region ); node; node = node === document.body ? null : node.parentElement ) chain.push( node );
	( globalThis as typeof globalThis & { __dlaFlowChain?: Element[] } ).__dlaFlowChain = chain;
}

/** The nearest held element still showing content: the region a flow replaces its steps in. */
export function survivingFlowRegion(): string | null {
	const chain = ( globalThis as typeof globalThis & { __dlaFlowChain?: Element[] } ).__dlaFlowChain ?? [];
	const survivor = chain.find( node => node.isConnected && node.checkVisibility( { visibilityProperty: true } ) && ( node as HTMLElement ).innerText.trim() );
	return survivor ? survivor === document.body ? 'body' : window.__dlaPage.selectorPath( survivor, { stop: document.body, prefix: 'body > ', id: 'unique-target' } ) : null;
}

/** Resolve once the document stops changing and its finite animations end, or at the bound. */
export function flowSettled( { quietMs, maxMs }: { quietMs: number; maxMs: number } ): Promise< void > {
	return new Promise( resolve => {
		const started = performance.now();
		let changed = started;
		const observer = new MutationObserver( () => { changed = performance.now(); } );
		observer.observe( document, { subtree: true, childList: true, attributes: true, characterData: true } );
		const check = () => {
			const now = performance.now();
			const moving = document.getAnimations().some( animation => animation.playState === 'running' && Number.isFinite( animation.effect?.getComputedTiming().endTime ) );
			if ( now - started < maxMs && ( moving || now - changed < quietMs ) ) { setTimeout( check, 25 ); return; }
			observer.disconnect();
			resolve();
		};
		setTimeout( check, 25 );
	} );
}
