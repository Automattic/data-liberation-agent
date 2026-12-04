import { DEFAULT_MAX_FILE_BYTES } from './export-file-limit.js';

/**
 * Default source-document admission budget shared by HTTP acquisition and
 * browser navigation, in markup bytes (see {@link measureSourceDocument}).
 * Redirect inspection must see the complete admitted HTML (including late
 * active refresh declarations), not a truncated evidence prefix. HTTP
 * acquisition callers may explicitly supply their own markup budget.
 */
export const SOURCE_DOCUMENT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Hard ceiling on a source document's total decoded bytes, inline media
 * included, so a hostile document still cannot exhaust memory. It is the
 * per-file export limit: a page document over it cannot be exported (#2433).
 */
export const SOURCE_DOCUMENT_MAX_TOTAL_BYTES = DEFAULT_MAX_FILE_BYTES;

/** Longest media type (with parameters) recognized between `data:` and `;base64,`. */
const MAX_DATA_URL_MEDIA_TYPE = 256;
const BASE64_MARKER = ';base64,';

function isBase64Byte( code: number ): boolean {
	return ( code >= 0x41 && code <= 0x5a ) || ( code >= 0x61 && code <= 0x7a ) || ( code >= 0x30 && code <= 0x39 ) || code === 0x2b || code === 0x2f || code === 0x3d || code === 0x2d || code === 0x5f;
}

/** Characters that cannot occur inside a data: URL's media type. */
function endsMediaType( code: number ): boolean {
	return code <= 0x20 || code === 0x22 || code === 0x27 || code === 0x28 || code === 0x29 || code === 0x2c || code === 0x3c || code === 0x3e;
}

/**
 * Total decoded bytes and markup bytes of a source document. Markup is the
 * document minus inline `data:…;base64,` URL payloads: those are media, costing
 * a linear scan rather than DOM expansion, which is what the markup budget
 * bounds (#689, #702). One pass; payload characters are ASCII, so their count
 * is their byte count in either representation.
 */
export function measureSourceDocument( body: Buffer | string ): { totalBytes: number; markupBytes: number } {
	const at = typeof body === 'string' ? ( index: number ) => body.charCodeAt( index ) : ( index: number ) => body[ index ]!;
	let payloadBytes = 0;
	let scanned = 0;
	for ( let marker = body.indexOf( BASE64_MARKER ); marker !== -1; marker = body.indexOf( BASE64_MARKER, scanned ) ) {
		let payloadEnd = marker + BASE64_MARKER.length;
		// Back over the media type to its `:`, never re-reading scanned bytes.
		let colon = marker - 1;
		const floor = Math.max( scanned, marker - MAX_DATA_URL_MEDIA_TYPE );
		while ( colon >= floor && at( colon ) !== 0x3a && ! endsMediaType( at( colon ) ) ) colon--;
		const isDataUrl = colon - 4 >= scanned && at( colon ) === 0x3a &&
			( at( colon - 4 ) | 0x20 ) === 0x64 && ( at( colon - 3 ) | 0x20 ) === 0x61 && ( at( colon - 2 ) | 0x20 ) === 0x74 && ( at( colon - 1 ) | 0x20 ) === 0x61;
		if ( isDataUrl ) {
			const start = payloadEnd;
			while ( payloadEnd < body.length && isBase64Byte( at( payloadEnd ) ) ) payloadEnd++;
			payloadBytes += payloadEnd - start;
		}
		scanned = payloadEnd;
	}
	const totalBytes = typeof body === 'string' ? Buffer.byteLength( body ) : body.length;
	return { totalBytes, markupBytes: totalBytes - payloadBytes };
}

/**
 * Why a decoded source document is refused, or undefined when it is admitted:
 * its markup must fit `markupLimit` and its total bytes the hard ceiling.
 */
export function sourceDocumentBudgetExceeded( body: Buffer | string, markupLimit: number = SOURCE_DOCUMENT_MAX_BYTES ): string | undefined {
	const { totalBytes, markupBytes } = measureSourceDocument( body );
	if ( totalBytes > SOURCE_DOCUMENT_MAX_TOTAL_BYTES ) return `Source document exceeds total byte ceiling (${ totalBytes } decoded bytes; limit ${ SOURCE_DOCUMENT_MAX_TOTAL_BYTES })`;
	if ( markupBytes > markupLimit ) return `Source document exceeds document byte budget (${ markupBytes } markup bytes of ${ totalBytes } decoded bytes; limit ${ markupLimit })`;
	return undefined;
}
