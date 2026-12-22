/**
 * In-page collectors for text a script re-breaks as the viewport changes.
 *
 * A runtime that measures text itself bakes each wrap into a `<br>` and
 * rewrites them on resize. `collectLineBreakRuns` reads every text run at the
 * widths the capture already visits; it only reads. `verifyReleasedBreaks`
 * proves the runs Node chose (see `line-break-decisions.ts`) wrap by
 * themselves where the script broke them: the trial needs the layout its own
 * mutation produces, so it changes and restores the page within one task, putting
 * the source's own nodes back.
 *
 * Collectors are self-contained: they are serialized into the page.
 */

/** One text run: an element whose descendants are only inline wrappers, text and `<br>`. */
export interface LineBreakRunFacts {
	tag: string;
	/** Its text, each `<br>` as `\n`; other line whitespace is a space. */
	text: string;
	/** Per `<br>`: whether the next word did not fit on the line it ends. */
	natural: boolean[];
	/** No line is wider than the run, so wrapping would add no line. */
	fits: boolean;
}

/** One run whose varying breaks are candidates for ordinary wrapping. */
export interface ReleasedBreakRun {
	tag: string;
	/** The run's text without whitespace; with `index` of `count` it names the run. */
	key: string;
	index: number;
	count: number;
	/** What stands between two of its characters: `\n` for an authored break, else the whitespace a width without a break shows. */
	gaps: Array< { offset: number; gap: string } >;
	/** The inline `white-space` that lets the run wrap; absent when it already does. */
	whiteSpace?: string;
}

/** Read every text run of the live document at the current width. */
export function collectLineBreakRuns( { maxRuns = 2000, maxText = 5000 }: { maxRuns?: number; maxText?: number } = {} ): LineBreakRunFacts[] {
	const runs = new Set< HTMLElement >();
	const texts = document.createTreeWalker( document.body, NodeFilter.SHOW_TEXT );
	for ( let node = texts.nextNode(); node && runs.size < maxRuns; node = texts.nextNode() ) {
		if ( ! /\S/.test( node.nodeValue! ) ) continue;
		let element = node.parentElement;
		while ( element && getComputedStyle( element ).display === 'inline' ) element = element.parentElement;
		if ( element instanceof HTMLElement && ! element.matches( 'body,script,style,noscript,template,textarea,option,title' ) ) runs.add( element );
	}
	const facts: LineBreakRunFacts[] = [];
	for ( const run of runs ) {
		// Anything but inline formatting has a box of its own on the line.
		const inner = [ ...run.querySelectorAll( '*' ) ];
		if ( ! inner.every( element => element.localName === 'br' || element instanceof HTMLElement && ! element.matches( 'img,input,button,select,video,iframe,canvas,object,embed' ) && getComputedStyle( element ).display === 'inline' ) ) continue;
		const style = getComputedStyle( run );
		const nodes: Array< Text | HTMLBRElement > = [];
		const walker = document.createTreeWalker( run, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT );
		for ( let node = walker.nextNode(); node; node = walker.nextNode() ) if ( node instanceof Text || node instanceof HTMLBRElement ) nodes.push( node );
		// A preserved newline breaks the line without a `<br>`.
		if ( style.whiteSpace.startsWith( 'pre' ) && nodes.some( node => node instanceof Text && /\n/.test( node.data.trim() ) ) ) continue;
		const text = nodes.map( node => node instanceof Text ? node.data.replace( /[\t\n\r\f]/g, ' ' ) : '\n' ).join( '' );
		if ( text.length > maxText ) continue;
		const breaks = nodes.filter( node => node instanceof HTMLBRElement );
		const fact: LineBreakRunFacts = { tag: run.localName, text, natural: breaks.map( () => false ), fits: true };
		facts.push( fact );
		const box = run.getBoundingClientRect();
		// An unrendered run says nothing about wrapping; a wrapping run without breaks already wraps.
		if ( box.width === 0 || run.offsetWidth === 0 || breaks.length === 0 && ! /^(?:nowrap|pre)$/.test( style.whiteSpace ) ) continue;
		const scale = box.width / run.offsetWidth;
		const inset = [ style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth ].reduce( ( sum, value ) => sum + ( Number.parseFloat( value ) || 0 ), 0 );
		const available = box.width - inset * scale;
		// Runtimes measure with their own rounding, so a word may miss or fit by a hair.
		const slack = 1 + available * .01;
		const width = ( characters: Array< [ Text, number ] > ) => {
			if ( characters.length === 0 ) return 0;
			const range = document.createRange();
			const [ last, lastOffset ] = characters[ characters.length - 1 ]!;
			range.setStart( ...characters[ 0 ]! );
			range.setEnd( last, lastOffset + 1 );
			const rects = [ ...range.getClientRects() ].filter( rect => rect.width > 0 );
			const end = rects[ rects.length - 1 ];
			if ( ! end ) return 0;
			// A segment that already wraps ends on its last line only.
			const line = rects.filter( rect => Math.min( rect.bottom, end.bottom ) - Math.max( rect.top, end.top ) > Math.min( rect.height, end.height ) / 2 );
			return Math.max( ...line.map( rect => rect.right ) ) - Math.min( ...line.map( rect => rect.left ) );
		};
		// Lines as their visible characters; collapsed edge spaces take no part.
		const lines: Array< Array< [ Text, number ] > > = [ [] ];
		for ( const node of nodes ) {
			if ( node instanceof HTMLBRElement ) { lines.push( [] ); continue; }
			for ( let index = 0; index < node.data.length; index++ ) if ( /\S/.test( node.data[ index ]! ) ) lines[ lines.length - 1 ]!.push( [ node, index ] );
		}
		// The run's own space, as it renders between two of its words.
		let space = Number.parseFloat( style.fontSize ) * scale * .25;
		for ( const node of nodes ) {
			const at = node instanceof Text ? node.data.search( /\S\s\S/ ) : -1;
			if ( at === -1 ) continue;
			const range = document.createRange();
			range.setStart( node, at + 1 );
			range.setEnd( node, at + 2 );
			const rect = range.getBoundingClientRect();
			// Zero where the run already wraps at that space.
			if ( rect.width > 0 ) { space = rect.width; break; }
		}
		lines.forEach( ( line, index ) => {
			const length = width( line );
			if ( length > available + slack ) fact.fits = false;
			const next = lines[ index + 1 ];
			if ( ! next ) return;
			// The first unbreakable piece of the next line: up to whitespace or after a hyphen.
			let size = next.length ? 1 : 0;
			while ( size < next.length ) {
				const [ node, offset ] = next[ size - 1 ]!, [ after, afterOffset ] = next[ size ]!;
				if ( /[-\u2010\u2013\u2014]/.test( node.data[ offset ]! ) || ( node === after ? afterOffset !== offset + 1 : /\s$/.test( node.data ) || /^\s/.test( after.data ) ) ) break;
				size++;
			}
			fact.natural[ index ] = line.length > 0 && size > 0 && getComputedStyle( breaks[ index ]! ).display !== 'none' &&
				length + space + width( next.slice( 0, size ) ) > available - slack;
		} );
	}
	return facts;
}

/**
 * Try each run without its script-written breaks at the current width, and return
 * those that wrap exactly where they did, each with the `white-space` it needs.
 * A run sized by its own content would lose its lines, so its width must not
 * depend on that content.
 */
export function verifyReleasedBreaks( runs: ReleasedBreakRun[] ): ReleasedBreakRun[] {
	const bare = ( text: string | null ) => ( text ?? '' ).replace( /\s+/g, '' );
	const verified: ReleasedBreakRun[] = [];
	const lineStarts = ( element: Element ) => {
		const walker = document.createTreeWalker( element, NodeFilter.SHOW_TEXT );
		const range = document.createRange();
		const starts: number[] = [];
		let offset = 0, previous: DOMRect | undefined;
		for ( let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null ) {
			for ( let index = 0; index < node.data.length; index++ ) {
				if ( ! /\S/.test( node.data[ index ]! ) ) continue;
				range.setStart( node, index );
				range.setEnd( node, index + 1 );
				const rect = range.getBoundingClientRect();
				if ( previous && Math.abs( rect.top + rect.height / 2 - previous.top - previous.height / 2 ) > rect.height / 2 ) starts.push( offset );
				previous = rect;
				offset++;
			}
		}
		return starts.join();
	};
	const names = new Map< string, HTMLElement[] >();
	for ( const run of runs ) {
		const name = `${ run.tag }|${ run.key }`;
		if ( ! names.has( name ) ) {
			// The run is the innermost element of its tag holding the text.
			const same = [ ...document.body.querySelectorAll< HTMLElement >( run.tag ) ].filter( element => bare( element.textContent ) === run.key );
			names.set( name, same.filter( element => ! same.some( other => other !== element && element.contains( other ) ) ) );
		}
		const elements = names.get( name )!;
		const element = elements[ run.index ];
		if ( ! element || elements.length !== run.count || element.offsetWidth === 0 ) continue;
		const style = element.getAttribute( 'style' );
		const before = lineStarts( element ), width = element.getBoundingClientRect().width;
		const swapped: Array< [ HTMLBRElement, Text ] > = [];
		try {
			let offset = 0;
			const walker = document.createTreeWalker( element, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT );
			const found: Array< [ HTMLBRElement, string ] > = [];
			for ( let node = walker.nextNode(); node; node = walker.nextNode() ) {
				if ( node instanceof Text ) offset += bare( node.data ).length;
				else if ( node instanceof HTMLBRElement ) {
					const at = offset;
					const gap = run.gaps.find( candidate => candidate.offset === at )?.gap ?? '';
					if ( gap !== '\n' ) found.push( [ node, gap ] );
				}
			}
			for ( const [ br, gap ] of found ) {
				const text = document.createTextNode( gap );
				br.replaceWith( text );
				swapped.push( [ br, text ] );
			}
			const current = getComputedStyle( element ).whiteSpace;
			const whiteSpace = current === 'nowrap' ? 'normal' : current === 'pre' ? 'pre-wrap' : undefined;
			if ( whiteSpace ) element.style.setProperty( 'white-space', whiteSpace );
			const wraps = [ element, ...element.querySelectorAll< HTMLElement >( '*' ) ].every( node => ! bare( node.textContent ) || ! /^(?:nowrap|pre)$/.test( getComputedStyle( node ).whiteSpace ) );
			const after = lineStarts( element );
			element.style.setProperty( 'contain', 'inline-size', 'important' );
			const definite = Math.abs( element.getBoundingClientRect().width - width ) < 1;
			if ( wraps && definite && after === before ) verified.push( whiteSpace ? { ...run, whiteSpace } : run );
		} finally {
			for ( const [ br, text ] of swapped ) text.replaceWith( br );
			if ( style === null ) element.removeAttribute( 'style' );
			else element.setAttribute( 'style', style );
		}
	}
	return verified;
}
