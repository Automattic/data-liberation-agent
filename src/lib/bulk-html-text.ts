import { Tokenizer } from 'parse5';

/**
 * Makes parse5 read runs of ordinary characters at once. Import for its side
 * effect, once per thread, before parsing.
 *
 * parse5 appends text and attribute values one character at a time, and every
 * append allocates. Captured pages carry megabytes of inline styles and
 * scripts and are parsed many times, so that was 41% of everything Node
 * allocated in a Wix capture, and most of the parsing time.
 *
 * After parse5 handles an ordinary character in one of these states, the
 * ordinary characters following it can only extend the same token. They are
 * appended in one slice, and the input position moves past them. Everything
 * else (markup, character references, whitespace in text, line breaks, control
 * and non-ASCII characters) still goes through parse5, so trees, source
 * locations and parse errors are unchanged.
 */

/** Printable ASCII except `&` and `<`. */
const TEXT_RUN = /[!-%'-;=-~]+/y;
/** Printable ASCII and spaces, except `&` and either quote. */
const VALUE_RUN = /[ !#-%(-~]+/y;

/** The tokenizer internals used here, private in parse5's types. */
interface TokenizerState {
	preprocessor: { html: string; pos: number };
	consumedAfterSnapshot: number;
	currentCharacterToken: { chars: string } | null;
	currentAttr: { value: string };
}
type StateHandler = ( this: TokenizerState, codePoint: number ) => void;

const appendText = ( tokenizer: TokenizerState, run: string ): void => { tokenizer.currentCharacterToken!.chars += run; };
const appendValue = ( tokenizer: TokenizerState, run: string ): void => { tokenizer.currentAttr.value += run; };

const STATES = [
	[ '_stateData', TEXT_RUN, appendText ],
	[ '_stateRcdata', TEXT_RUN, appendText ],
	[ '_stateRawtext', TEXT_RUN, appendText ],
	[ '_stateScriptData', TEXT_RUN, appendText ],
	[ '_stateAttributeValueDoubleQuoted', VALUE_RUN, appendValue ],
	[ '_stateAttributeValueSingleQuoted', VALUE_RUN, appendValue ],
] as const;

const handlers = Tokenizer.prototype as unknown as Record< string, StateHandler >;
for ( const [ name, run, append ] of STATES ) {
	const handle = handlers[ name ];
	// A parse5 release that renames a state keeps its own handling of it.
	if ( ! handle ) continue;
	handlers[ name ] = function ( codePoint ) {
		handle.call( this, codePoint );
		const input = this.preprocessor;
		run.lastIndex = input.pos;
		if ( input.html.charCodeAt( input.pos ) !== codePoint || ! run.test( input.html ) ) return;
		const from = input.pos + 1, end = run.lastIndex;
		if ( end === from ) return;
		append( this, input.html.slice( from, end ) );
		input.pos = end - 1;
		this.consumedAfterSnapshot += end - from;
	};
}
