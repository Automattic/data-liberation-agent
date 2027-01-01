// src/lib/fidelity/refused-images.ts
//
// An image the source's own page was refused (a host that answers 403 to
// visitors coming from another site) while capture could download it. The copy
// keeps the working picture; the reference shows a broken image, which can also
// be another size. Comparing the two needs the copy with that one image broken.
//
// Rules:
// - Only a refusal the reference recorded for this very view counts.
// - 404 and 410 are not refusals: the file is gone and the copy shows no picture.
// - The picture must be found exactly once and must load before it is broken.
//   An image that is not found is measured as it is.
// - Only that element changes. Everything around it is measured as usual.
// - Only the replayed capture is broken. An import is compared with the capture
//   as shipped, so it must show the picture, in the same place and size.
//
import type { Page } from 'playwright';
import { BROKEN_IMAGE_DATA_URL } from '../portable-assets.js';
import { srcsetReferences } from '../srcset.js';

export interface RefusedImage {
	url: string;
	status: number;
	/** URL path of the file the copy ships for it. */
	path: string;
}

/** The refusals recorded for one view whose picture the capture shipped as a file. */
export function refusedImages(
	recorded: Array< { url: string; status: number } > | undefined,
	assets: Array< { path?: string; source_urls?: string[] } > | undefined,
	websiteRoot = 'website'
): RefusedImage[] {
	return ( recorded ?? [] ).filter( ( { status } ) => status !== 404 && status !== 410 ).flatMap( ( { url, status } ) => {
		const file = assets?.find( asset => asset.source_urls?.includes( url ) )?.path;
		return file?.startsWith( `${ websiteRoot }/` ) ? [ { url, status, path: file.slice( websiteRoot.length ) } ] : [];
	} );
}

/** Breaks the refused images of a replayed capture. Reports what it accepted, and any picture that does not load. */
export async function breakRefusedImages( page: Page, refusals: RefusedImage[] ): Promise< { notes: string[]; failures: string[] } > {
	const notes: string[] = [], failures: string[] = [];
	const declared = await page.evaluate( () => [ ...document.querySelectorAll( 'img' ) ].map( image => ( {
		urls: [ image.currentSrc, image.src ],
		srcsets: [ image, ...image.closest( 'picture' )?.querySelectorAll( 'source' ) ?? [] ].map( element => element.srcset ),
		base: document.baseURI,
	} ) ) );
	const paths = declared.map( ( { urls, srcsets, base } ) => new Set( [ ...urls, ...srcsets.flatMap( srcsetReferences ) ].flatMap( url => {
		try { return url ? [ decodeURIComponent( new URL( url, base ).pathname ) ] : []; } catch { return []; }
	} ) ) );
	for ( const { url, status, path } of refusals ) {
		const found = paths.flatMap( ( set, index ) => set.has( path ) ? [ index ] : [] );
		if ( found.length !== 1 ) continue;
		const loaded = await page.evaluate( async ( { index, broken } ) => {
			const image = document.querySelectorAll( 'img' )[ index ]!;
			image.loading = 'eager';
			const loads = await Promise.race( [ image.decode().then( () => image.naturalWidth > 0, () => false ), new Promise< boolean >( resolve => setTimeout( resolve, 5_000, false ) ) ] );
			if ( ! loads ) return false;
			for ( const source of image.closest( 'picture' )?.querySelectorAll( 'source' ) ?? [] ) source.removeAttribute( 'srcset' );
			image.removeAttribute( 'srcset' );
			image.src = broken;
			await image.decode().catch( () => {} );
			return true;
		}, { index: found[ 0 ]!, broken: BROKEN_IMAGE_DATA_URL } );
		if ( loaded ) notes.push( `shown in the copy, refused on the source (HTTP ${ status }): ${ url }` );
		else failures.push( `image refused on the source does not load in the copy: ${ url }` );
	}
	return { notes, failures };
}
