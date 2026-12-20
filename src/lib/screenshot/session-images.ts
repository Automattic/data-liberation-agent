import { createHash } from 'node:crypto';
import type { Page } from 'playwright';
import { imageContentType } from '../image-assets.js';
import { extensionFromContentType } from '../media-fetch/media.js';
import type { CapturedResourceStore } from './resource-capture.js';

// Session images are filed under a path of their own on the source origin:
// their bytes have no source URL, and the copy must never reference the
// session-only `blob:` URL they were read from.
const SESSION_IMAGE_PATH = '/_dla/session-images/';
/** The durable URL `capturePageHtml` writes into the copy's `src` (serialize-document-facts.ts). */
export const SESSION_IMAGE_ATTRIBUTE = 'data-blocks-engine-capture-session-image';
// Matches the per-resource image ceiling in resource-capture.ts.
const MAX_SESSION_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * Give every loaded `<img>` whose source is a `blob:` object URL a durable copy.
 *
 * A page that builds or decodes its images in script (fetched bytes, a canvas
 * export) shows them through `URL.createObjectURL`. That URL only exists in
 * this page session, so serialization treats it as non-durable and the copy
 * would ship a dead image. While the session is live, the bytes are read back
 * (`fetch` of the object URL; a revoked URL falls back to a PNG drawn from the
 * decoded image), recorded as a generated resource like any captured image, and
 * the element is marked with that URL. The live `src` is never changed, so
 * later probes still see the page as rendered; only the serialized copy
 * references the stored file.
 *
 * The stored type comes from the bytes' signature, so an SVG stays SVG.
 * Best-effort: an image that is not decoded, or whose bytes cannot be read,
 * keeps no marker.
 */
export async function preserveSessionImages(
	page: Page,
	resourceStore: CapturedResourceStore,
	documentUrl: string
): Promise< void > {
	const images = await page.evaluate(
		async ( { marker, maxBytes } ) => {
			const isSessionUrl = ( value: string | null | undefined ) => /^blob:/i.test( value?.trim() ?? '' );
			const asDataUrl = ( blob: Blob ) => new Promise< string >( ( done, fail ) => {
				const reader = new FileReader();
				reader.onload = () => done( String( reader.result ) );
				reader.onerror = () => fail( reader.error );
				reader.readAsDataURL( blob );
			} );
			const read = async ( image: HTMLImageElement, url: string ): Promise< string > => {
				try {
					const blob = await ( await fetch( url ) ).blob();
					return blob.size > 0 && blob.size <= maxBytes ? await asDataUrl( blob ) : '';
				} catch {
					// A revoked object URL: the decoded image is still on screen.
					if ( ! image.complete || ! image.naturalWidth || ! image.naturalHeight ) return '';
					const canvas = document.createElement( 'canvas' );
					canvas.width = image.naturalWidth;
					canvas.height = image.naturalHeight;
					try {
						canvas.getContext( '2d' )?.drawImage( image, 0, 0 );
						return canvas.toDataURL( 'image/png' );
					} catch {
						return '';
					}
				}
			};
			const byUrl = new Map< string, string >();
			const images: Array< { id: string; dataUrl: string } > = [];
			for ( const image of document.querySelectorAll( 'img' ) ) {
				image.removeAttribute( marker );
				const attribute = image.getAttribute( 'src' );
				if ( ! isSessionUrl( attribute ) ) continue;
				const url = isSessionUrl( image.currentSrc ) ? image.currentSrc : new URL( attribute!.trim(), document.baseURI ).href;
				let id = byUrl.get( url );
				if ( id === undefined ) {
					const dataUrl = await read( image, url );
					if ( ! dataUrl.includes( ';base64,' ) ) continue;
					id = String( images.length );
					byUrl.set( url, id );
					images.push( { id, dataUrl } );
				}
				image.setAttribute( marker, id );
			}
			return images;
		},
		{ marker: SESSION_IMAGE_ATTRIBUTE, maxBytes: MAX_SESSION_IMAGE_BYTES }
	);
	if ( ! Array.isArray( images ) || images.length === 0 ) return;

	const durable: Record< string, string > = {};
	for ( const { id, dataUrl } of images ) {
		const body = Buffer.from( dataUrl.slice( dataUrl.indexOf( ',' ) + 1 ), 'base64' );
		// The declared Blob type is a claim; the bytes name the format and extension.
		const contentType = imageContentType( body );
		if ( ! contentType ) continue;
		const hash = createHash( 'sha256' ).update( body ).digest( 'hex' ).slice( 0, 16 );
		const url = new URL( `${ SESSION_IMAGE_PATH }${ hash }${ extensionFromContentType( contentType ) }`, documentUrl ).href;
		if ( resourceStore.recordGeneratedResource( url, body, contentType ) ) durable[ id ] = url;
	}
	await page.evaluate(
		( { marker, durable } ) => {
			for ( const image of document.querySelectorAll( `img[${ marker }]` ) ) {
				const url = durable[ image.getAttribute( marker ) ?? '' ];
				if ( url ) image.setAttribute( marker, url );
				else image.removeAttribute( marker );
			}
		},
		{ marker: SESSION_IMAGE_ATTRIBUTE, durable }
	);
}
