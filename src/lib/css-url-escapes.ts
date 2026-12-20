/** Decode a CSS URL token per CSS Syntax §4.3.6, including string continuations. */
export function decodeCssUrl( value: string ): string {
	return value.replace( /\\(?:([\da-f]{1,6})(?:\r\n|[\t\n\f\r ])?|(\r\n|[\n\f\r])|([\s\S])|$)/gi, ( _match, hex: string | undefined, newline: string | undefined, escaped: string | undefined ) => {
		if ( hex ) { const point = Number.parseInt( hex, 16 ); return String.fromCodePoint( point === 0 || point > 0x10ffff || ( point >= 0xd800 && point <= 0xdfff ) ? 0xfffd : point ); }
		return newline ? '' : escaped && escaped !== '\0' ? escaped : '\ufffd';
	} );
}

const WHITESPACE = String.raw`[\t\n\f\r ]`;
const ESCAPE = String.raw`\\(?:(?:[\da-f]{6}|[\da-f]{1,5}(?![\da-f]))(?:\r\n|${ WHITESPACE })?|[^\da-f\r\n\f])`;
// Keep the full escape (including any hex terminator) inside the URL value.
const BARE_URL = String.raw`(?:${ ESCAPE }|[^\t\n\f\r "'()\\])*`;
const quotedValue = ( quote: string, value: string ) => String.raw`(?<${ quote }>["'])(?<${ value }>(?:\\(?:\r\n|[\s\S])|(?!\k<${ quote }>)[^\\\n\r\f])*)\k<${ quote }>`;
// Capture-state JSON and HTML can encode the delimiters rather than the CSS value.
const SERIALIZED_URL = String.raw`(?<delimiter>\\(?:["']|&quot;|&#34;|&#x22;|&apos;|&#39;|&#x27;)|&quot;|&#34;|&#x22;|&apos;|&#39;|&#x27;)(?<serialized>[\s\S]*?)\k<delimiter>`;
const URL_FUNCTION = String.raw`\burl\(${ WHITESPACE }*(?:${ SERIALIZED_URL }|${ quotedValue( 'quote', 'string' ) }|(?<bare>${ BARE_URL }))${ WHITESPACE }*\)`;
const IMPORT_STRING = quotedValue( 'importQuote', 'importString' );
const URL_TOKENS = new RegExp( String.raw`(?<import>@import${ WHITESPACE }*)?${ URL_FUNCTION }|@import${ WHITESPACE }*${ IMPORT_STRING }`, 'dgi' );

/** Read references shared by dependency discovery and stylesheet rewriting. */
export function* cssUrlTokens( css: string ) {
	for ( const match of css.matchAll( URL_TOKENS ) ) {
		const group = match.groups!;
		const key = group.serialized !== undefined ? 'serialized' : group.string !== undefined ? 'string' : group.bare !== undefined ? 'bare' : 'importString';
		const raw = group[ key ];
		const [ valueStart, valueEnd ] = match.indices!.groups![ key ];
		const start = match.index!;
		const stringImport = key === 'importString';
		yield { url: decodeCssUrl( raw ), start, end: start + match[ 0 ].length, valueStart, valueEnd, quote: group.quote ?? group.importQuote ?? group.delimiter, stylesheet: stringImport || group.import !== undefined, stringImport };
	}
}

function escapeCssString( value: string, quote = '"' ): string {
	return value.replace( /\\|["'\n\r\f]/g, character => {
		if ( character === '\n' || character === '\r' || character === '\f' ) return `\\${ character.charCodeAt( 0 ).toString( 16 ) } `;
		return character === '\\' || character === quote ? `\\${ character }` : character;
	} );
}

/** Rewrite decoded identities, preserving the original spelling when unmapped. */
export function rewriteCssUrlReferences(
	css: string,
	replaceUrl: ( url: string ) => string,
	replaceOther: ( content: string ) => string = text => text,
	alwaysQuote = false
): string {
	let result = '';
	let offset = 0;
	for ( const token of cssUrlTokens( css ) ) {
		result += replaceOther( css.slice( offset, token.start ) );
		const replacement = replaceUrl( token.url );
		if ( replacement === token.url ) result += css.slice( token.start, token.end );
		else if ( alwaysQuote || ( ! token.quote && /[\s"'()\\]/.test( replacement ) ) ) result += quotedReference( token, replacement );
		else {
			const value = token.quote === '"' || token.quote === "'" ? escapeCssString( replacement, token.quote ) : replacement;
			result += css.slice( token.start, token.valueStart ) + value + css.slice( token.valueEnd, token.end );
		}
		offset = token.end;
	}
	return result + replaceOther( css.slice( offset ) );
}

function quotedReference( token: { stylesheet: boolean; stringImport: boolean }, url: string ): string {
	const quoted = `"${ escapeCssString( url ) }"`;
	return token.stringImport ? `@import ${ quoted }` : `${ token.stylesheet ? '@import ' : '' }url(${ quoted })`;
}
