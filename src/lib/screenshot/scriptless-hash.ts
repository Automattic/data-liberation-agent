import { createHash } from 'node:crypto';

/**
 * The box-tree sidecar field Blocks Engine binds beside `source_hash`
 * (`BoxTree::SCRIPTLESS_HASH_KEY`). An importer's client-script policy strips
 * scripts before compilation, so the raw `source_hash` no longer matches the
 * bytes the compiler receives; this digest still does.
 */
export const SCRIPTLESS_HASH_KEY = 'scriptless_source_hash';

// PHP's ctype_space() and PCRE's non-Unicode \s: ASCII whitespace only.
const SPACE = ' \t\n\v\f\r';
const isSpace = (char: string | undefined): boolean => char !== undefined && char !== '' && SPACE.includes(char);
const TAG_NAME = /<(\/)?([a-z][^ \t\n\v\f\r/><]*)(?=[ \t\n\v\f\r/>])/iy;
const RAW_TEXT = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);

/** End of a start or end tag whose name ends at `offset`: quoted values may hold `>`. */
function tagEnd(html: string, offset: number): number | null {
	const length = html.length;
	while (offset < length) {
		while (offset < length && html[offset] !== '=' && html[offset] !== '>') offset++;
		if (offset >= length) break;
		if (html[offset] === '>') return offset;
		offset++;
		while (offset < length && isSpace(html[offset])) offset++;
		if (offset >= length) break;
		if (html[offset] === '>') return offset;
		if (html[offset] === '"' || html[offset] === "'") {
			const end = html.indexOf(html[offset], offset + 1);
			if (end === -1) return null;
			offset = end + 1;
		} else {
			// Quotes inside an unquoted value are ordinary bytes.
			while (offset < length && !isSpace(html[offset]) && html[offset] !== '>') offset++;
			if (offset < length && html[offset] === '>') return offset;
		}
	}
	return null;
}

function closingTagEnd(html: string, lower: string, offset: number, name: string): number | null {
	const prefix = `</${name}`;
	for (let close = lower.indexOf(prefix, offset); close !== -1; close = lower.indexOf(prefix, offset)) {
		const boundary = html[close + prefix.length];
		if (boundary !== '>' && boundary !== '/' && !isSpace(boundary)) {
			offset = close + prefix.length;
			continue;
		}
		const end = tagEnd(html, close + prefix.length);
		return end === null ? null : end + 1;
	}
	return null;
}

/** Attribute names (lowercased) to raw values of one start tag; the first occurrence wins. */
function attributes(tag: string): Map<string, string> {
	const length = tag.length;
	let offset = tag.indexOf('<') + 1;
	while (offset < length && isSpace(tag[offset])) offset++;
	if (offset < length && tag[offset] === '/') offset++;
	while (offset < length && !isSpace(tag[offset]) && tag[offset] !== '>' && tag[offset] !== '/') offset++;
	const found = new Map<string, string>();
	while (offset < length) {
		while (offset < length && isSpace(tag[offset])) offset++;
		if (offset >= length || tag[offset] === '>' || tag[offset] === '/') break;
		let start = offset;
		while (offset < length && !isSpace(tag[offset]) && !'=>/"\'<'.includes(tag[offset])) offset++;
		if (start === offset) break;
		const name = tag.slice(start, offset).toLowerCase();
		while (offset < length && isSpace(tag[offset])) offset++;
		let value = '';
		if (offset < length && tag[offset] === '=') {
			offset++;
			while (offset < length && isSpace(tag[offset])) offset++;
			if (offset >= length) break;
			if (tag[offset] === '"' || tag[offset] === "'") {
				const quote = tag[offset++];
				start = offset;
				while (offset < length && tag[offset] !== quote) offset++;
				if (offset >= length) break;
				value = tag.slice(start, offset);
				offset++;
			} else {
				start = offset;
				let malformed = false;
				while (offset < length && !isSpace(tag[offset]) && tag[offset] !== '>') {
					if ('"\'<'.includes(tag[offset])) { malformed = true; break; }
					offset++;
				}
				if (malformed) break;
				value = tag.slice(start, offset);
			}
		}
		if (!found.has(name)) found.set(name, value);
	}
	return found;
}

const trimPhp = (value: string): string => value.replace(/^[ \t\n\r\0\v]+|[ \t\n\r\0\v]+$/g, '');

function preloadsScript(tag: string): boolean {
	const attrs = attributes(tag);
	const relations = trimPhp(attrs.get('rel') ?? '').toLowerCase().split(/[ \t\n\v\f\r]+/);
	return relations.includes('modulepreload') || (relations.includes('preload') && trimPhp(attrs.get('as') ?? '').toLowerCase() === 'script');
}

/**
 * Blocks Engine's `BoxTree::scriptlessHash()`: SHA-256 of a document without
 * comments, `script` elements, and `link` tags that preload script. Tags are
 * found as Blocks Engine's `HtmlTagScanner` finds them, byte for byte, so raw
 * text (a script body, a style sheet) hides tag examples. None of the removed
 * markup has a box, so the sidecar's observations hold for the stripped bytes.
 */
export function scriptlessHash(document: Buffer | string): string {
	// One char per byte: offsets and slices match the PHP scanner's.
	const html = (typeof document === 'string' ? Buffer.from(document, 'utf8') : document).toString('latin1');
	const lower = html.toLowerCase();
	const length = html.length;
	const ranges: Array<[number, number]> = [];
	let offset = 0;
	for (let open = html.indexOf('<', offset); offset < length && open !== -1; open = html.indexOf('<', offset)) {
		if (html.startsWith('<!--', open)) {
			const end = html.indexOf('-->', open + 4);
			offset = end === -1 ? length : end + 3;
			ranges.push([open, offset]);
			continue;
		}
		if (html[open + 1] === '!' || html[open + 1] === '?') {
			const end = html.indexOf('>', open + 2);
			offset = end === -1 ? length : end + 1;
			continue;
		}
		TAG_NAME.lastIndex = open;
		const match = TAG_NAME.exec(html);
		if (!match) {
			offset = open + 1;
			continue;
		}
		const name = match[2].toLowerCase();
		const openEnd = tagEnd(html, open + match[0].length);
		if (openEnd === null) break;
		offset = openEnd + 1;
		if (match[1] === '/') continue;
		if (name === 'plaintext') break;
		if (RAW_TEXT.has(name)) {
			const end = closingTagEnd(html, lower, offset, name);
			if (end === null) break;
			offset = end;
		}
		if (name === 'script' || (name === 'link' && preloadsScript(html.slice(open, openEnd + 1)))) ranges.push([open, offset]);
	}
	let kept = '';
	let cursor = 0;
	for (const [start, end] of ranges) {
		kept += html.slice(cursor, start);
		cursor = end;
	}
	return createHash('sha256').update(Buffer.from(kept + html.slice(cursor), 'latin1')).digest('hex');
}
