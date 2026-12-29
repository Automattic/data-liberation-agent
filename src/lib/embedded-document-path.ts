export const EMBEDDED_DOCUMENT_ATTRIBUTE = 'data-blocks-engine-capture-embedded-document';
export const EMBEDDED_DOCUMENT_SANDBOX = 'allow-scripts allow-forms allow-popups allow-downloads';

/** An opaque, content-addressed asset, even though the extension is HTML. */
export function isEmbeddedDocumentPath( path: string ): boolean {
	return /^embedded-documents\/[a-f0-9]{64}\.html$/.test( path );
}
