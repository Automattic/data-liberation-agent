import type { Page } from 'playwright';
import { parseSrcset } from '../srcset.js';
import { waitForImages } from '../screenshot/page-helpers.js';

/**
 * A `srcset` that lists one file at several densities (`/a.webp, /a.webp 3x`)
 * has no single rendered size: Chromium picks by the screen's density on a
 * first load, then prefers the densest entry once the file is cached, so the
 * image's natural size depends on timing. Keep only the entry a first load
 * picks, for each such file. Both sides of a comparison go through here.
 */
export function singleDensityPerFile( srcset: string, screenDensity: number ): string {
	const candidates = parseSrcset( srcset );
	const isDensity = ( { density, descriptors }: typeof candidates[ number ] ) => density || ! descriptors.length;
	const kept = candidates.filter( candidate => {
		if ( ! isDensity( candidate ) ) return true;
		const sizes = candidates.filter( other => isDensity( other ) && other.url === candidate.url ).map( other => other.size ).sort( ( a, b ) => a - b );
		return candidate.size === ( sizes.find( size => size >= screenDensity ) ?? sizes.at( -1 ) );
	} );
	return kept.length === candidates.length ? srcset : kept.map( ( { url, descriptors } ) => [ url, ...descriptors ].join( ' ' ) ).join( ', ' );
}

/** Apply {@link singleDensityPerFile} to every image in the page, and wait for the ones that reload. */
export async function settleSameFileDensities( page: Page ): Promise< void > {
	const { srcsets, screenDensity } = await page.evaluate( () => ( {
		srcsets: [ ...new Set( [ ...document.querySelectorAll( 'img[srcset*=","],picture>source[srcset*=","]' ) ].map( node => node.getAttribute( 'srcset' )! ) ) ],
		screenDensity: devicePixelRatio,
	} ) );
	const changes = srcsets.map( srcset => [ srcset, singleDensityPerFile( srcset, screenDensity ) ] as const ).filter( ( [ before, after ] ) => before !== after );
	if ( ! changes.length ) return;
	await page.evaluate( entries => {
		const changed = new Map( entries );
		for ( const node of document.querySelectorAll( 'img[srcset],picture>source[srcset]' ) ) {
			const srcset = changed.get( node.getAttribute( 'srcset' )! );
			if ( srcset !== undefined ) node.setAttribute( 'srcset', srcset );
		}
	}, changes );
	await waitForImages( page );
}
