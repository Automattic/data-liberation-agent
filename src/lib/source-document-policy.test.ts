import { describe, expect, it } from 'vitest';
import { measureSourceDocument, SOURCE_DOCUMENT_MAX_BYTES, SOURCE_DOCUMENT_MAX_TOTAL_BYTES, sourceDocumentBudgetExceeded } from './source-document-policy.js';

const inlineMedia = (payloadBytes: number) => `<img src="data:image/png;base64,${ 'A'.repeat( payloadBytes ) }" alt="">`;

describe( 'source document admission', () => {
	it( 'measures markup as the decoded document minus inline base64 data: payloads', () => {
		const html = `<p>Hi</p>${ inlineMedia( 8 ) }<style>a{background:url(DATA:image/svg+xml;charset=utf-8;base64,QUJD==)}</style>`;
		expect( measureSourceDocument( html ) ).toEqual( { totalBytes: Buffer.byteLength( html ), markupBytes: Buffer.byteLength( html ) - 8 - 6 } );
		expect( measureSourceDocument( Buffer.from( html ) ) ).toEqual( measureSourceDocument( html ) );
		// Only a data: URL's base64 payload is media; lookalikes stay markup.
		for ( const markup of [ ';base64,QUJD', 'data: x;base64,QUJD', 'data:image/png,QUJD', '<p>data:</p>;base64,QUJD' ] )
			expect( measureSourceDocument( markup ).markupBytes ).toBe( markup.length );
	} );

	it( 'admits small markup with large inline media and refuses oversized markup or total bytes', () => {
		const media = `<h1>Inline</h1>${ inlineMedia( SOURCE_DOCUMENT_MAX_BYTES + 1 ) }`;
		expect( sourceDocumentBudgetExceeded( media ) ).toBeUndefined();
		expect( sourceDocumentBudgetExceeded( Buffer.from( media ) ) ).toBeUndefined();
		expect( sourceDocumentBudgetExceeded( 'x'.repeat( SOURCE_DOCUMENT_MAX_BYTES + 1 ) ) ).toMatch( /document byte budget \(8388609 markup bytes of 8388609 decoded bytes; limit 8388608\)/ );
		expect( sourceDocumentBudgetExceeded( '<p>Too large</p>', 4 ) ).toMatch( /document byte budget/ );
		expect( sourceDocumentBudgetExceeded( inlineMedia( SOURCE_DOCUMENT_MAX_TOTAL_BYTES ) ) ).toMatch( /total byte ceiling \(\d+ decoded bytes; limit 52428800\)/ );
	} );
} );
