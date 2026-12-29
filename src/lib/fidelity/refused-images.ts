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
//
import type { Page } from 'playwright';
import { BROKEN_IMAGE_DATA_URL } from '../portable-assets.js';
import { srcsetReferences } from '../srcset.js';
import { identifiedImages, imageHashRequests, measuredImages, observedImages } from './measure-decisions.js';
import { collectPageFacts, hashImageSources } from './page-facts.js';
import { IMAGE_SIZE_TOLERANCE_PX, matchRenderedImages, type RenderedImage } from './score.js';

export interface RefusedImage {
	url: string;
	status: number;
	/** URL path of the file the copy ships for it. */
	path: string;
}

interface PageImages {
	images: RenderedImage[];
	/** Position of each image's element among the document's `<img>` elements. */
	indexes: number[];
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

async function readImages( page: Page ): Promise< PageImages > {
	const facts = await page.evaluate( collectPageFacts, { skipScrollProbe: true } );
	const measured = facts.images.flatMap( ( fact, index ) =>
		measuredImages( [ fact ], facts.innerHeight, facts.location ).map( image => ( { image, index } ) ) );
	const images = measured.map( ( { image } ) => image );
	const requests = imageHashRequests( images );
	const hashes = requests.length ? await page.evaluate( hashImageSources, requests ) : [];
	return { images: observedImages( identifiedImages( images, requests.map( request => request.src ), hashes ) ), indexes: measured.map( ( { index } ) => index ) };
}

/** Whether the image at `index` loads; a lazy one is asked to. */
const loads = ( page: Page, index: number ): Promise< boolean > => page.evaluate( async at => {
	const image = document.querySelectorAll( 'img' )[ at ]!;
	image.loading = 'eager';
	return Promise.race( [ image.decode().then( () => image.naturalWidth > 0, () => false ), new Promise< boolean >( resolve => setTimeout( resolve, 5_000, false ) ) ] );
}, index );

const breakImages = ( page: Page, indexes: number[] ): Promise< void > => page.evaluate( async ( { indexes, broken } ) => {
	const images = [ ...document.querySelectorAll( 'img' ) ];
	await Promise.all( indexes.map( index => {
		const image = images[ index ]!;
		for ( const source of image.closest( 'picture' )?.querySelectorAll( 'source' ) ?? [] ) source.removeAttribute( 'srcset' );
		image.removeAttribute( 'srcset' );
		image.src = broken;
		return image.decode().catch( () => {} );
	} ) );
}, { indexes, broken: BROKEN_IMAGE_DATA_URL } );

/** One view's refused images: broken in the replayed capture, then in the page imported from it. */
export class RefusedImages {
	readonly failures: string[] = [];
	readonly notes: string[] = [];
	private portable: PageImages | undefined;
	private shown: Array< { refused: RefusedImage; index: number } > = [];

	constructor( private readonly refused: RefusedImage[] ) {}

	/** Break them in the captured website, where the receipt names each file. */
	async breakInCapture( page: Page, imported = false ): Promise< void > {
		if ( imported ) this.portable = await readImages( page );
		const declared = await page.evaluate( () => [ ...document.querySelectorAll( 'img' ) ].map( image => ( {
			urls: [ image.currentSrc, image.src ],
			srcsets: [ image, ...image.closest( 'picture' )?.querySelectorAll( 'source' ) ?? [] ].map( element => element.srcset ),
			base: document.baseURI,
		} ) ) );
		const paths = declared.map( ( { urls, srcsets, base } ) => new Set( [ ...urls, ...srcsets.flatMap( srcsetReferences ) ].flatMap( url => {
			try { return url ? [ decodeURIComponent( new URL( url, base ).pathname ) ] : []; } catch { return []; }
		} ) ) );
		for ( const refused of this.refused ) {
			const found = paths.flatMap( ( set, index ) => set.has( refused.path ) ? [ index ] : [] );
			if ( found.length !== 1 || this.portable && ! this.portable.indexes.includes( found[ 0 ]! ) ) continue;
			if ( await loads( page, found[ 0 ]! ) ) this.shown.push( { refused, index: found[ 0 ]! } );
			else this.failures.push( `image refused on the source does not load in the copy: ${ refused.url }` );
		}
		await breakImages( page, this.shown.map( ( { index } ) => index ) );
		if ( ! imported ) for ( const { refused } of this.shown ) this.report( refused );
	}

	/** Break their counterparts in an imported page, which names its files itself. */
	async breakInImport( page: Page ): Promise< void > {
		if ( ! this.portable || ! this.shown.length ) return;
		const imported = await readImages( page );
		const pairs = matchRenderedImages( this.portable.images, imported.images );
		const broken: number[] = [];
		for ( const { refused, index } of this.shown ) {
			const image = this.portable.images[ this.portable.indexes.indexOf( index ) ]!;
			const candidate = pairs.find( pair => pair.source === image )?.candidate;
			const at = candidate && imported.indexes[ imported.images.indexOf( candidate ) ]!;
			if ( ! candidate || at === undefined || ! await loads( page, at ) ) {
				this.failures.push( `image refused on the source does not load in the copy: ${ refused.url }` );
				continue;
			}
			// Broken, the picture's own size is gone: compare it while it shows.
			if ( Math.abs( candidate.width - image.width ) > IMAGE_SIZE_TOLERANCE_PX || Math.abs( candidate.height - image.height ) > IMAGE_SIZE_TOLERANCE_PX ) {
				this.failures.push( `image refused on the source is ${ candidate.width }x${ candidate.height } in the import, ${ image.width }x${ image.height } in the capture: ${ refused.url }` );
			}
			broken.push( at );
			this.report( refused );
		}
		await breakImages( page, broken );
	}

	private report( { url, status }: RefusedImage ): void {
		this.notes.push( `shown in the copy, refused on the source (HTTP ${ status }): ${ url }` );
	}
}
