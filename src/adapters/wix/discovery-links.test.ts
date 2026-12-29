import { describe, expect, it, vi } from 'vitest';
import { discoverLinkedRoutes, resolveCanonicalSiteUrl } from './discovery-links.js';

describe( 'discoverLinkedRoutes', () => {
	it( 'retains missing HTML links but does not schedule linked Word downloads as pages', async () => {
		const download = 'https://example.com/_files/ugd/flyer.docx?dn=Fly%20fishing.docx';
		const loadLinks = vi.fn( async () => [ '/missing-page', download, '/notes.doc' ] );
		const result = await discoverLinkedRoutes( {
			siteUrl: 'https://example.com/', initialUrls: [ download ], loadLinks, maxPages: 1,
		} );
		expect( result.urls ).toEqual( [ 'https://example.com/', 'https://example.com/missing-page' ] );
		expect( loadLinks ).toHaveBeenCalledTimes( 1 );
	} );

	it( 'merges partial sitemap inventory with recursively linked same-origin routes', async () => {
		const loadLinks = vi.fn( async ( url: string ) => {
			if ( url === 'https://example.com/' ) {
				return [
					'https://example.com/projects/one#details',
					'https://external.example/project',
					'/cart',
					'/media/photo.jpg',
				];
			}
			if ( url === 'https://example.com/projects/one' ) {
				return [ '/projects/two', '/projects/one/' ];
			}
			return [];
		} );

		const result = await discoverLinkedRoutes( {
			siteUrl: 'https://example.com/',
			initialUrls: [ 'https://example.com/', 'https://example.com/product/one' ],
			loadLinks,
		} );

		expect( result.urls ).toEqual( [
			'https://example.com/',
			'https://example.com/product/one',
			'https://example.com/projects/one',
			'https://example.com/projects/two',
		] );
		expect( result.failures ).toEqual( [] );
		expect( loadLinks ).not.toHaveBeenCalledWith( 'https://example.com/product/one' );
	} );

	it( 'bounds route retention and page probes independently', async () => {
		const loadLinks = vi.fn( async () => [ '/one', '/two', '/three' ] );
		const result = await discoverLinkedRoutes( {
			siteUrl: 'https://example.com/',
			initialUrls: [],
			loadLinks,
			maxPages: 1,
			maxUrls: 3,
		} );

		expect( result.urls ).toEqual( [
			'https://example.com/',
			'https://example.com/one',
			'https://example.com/two',
		] );
		expect( loadLinks ).toHaveBeenCalledTimes( 1 );
	} );

	it( 'keeps path-hosted sites within the supplied source root', async () => {
		const loadLinks = vi.fn( async () => [
			'/demone2/nimbus-commute/privacy-policy',
			'/demone2/nimbus-commute/accessibility-statement',
			'/website/templates',
			'/demone2/another-site',
		] );
		const result = await discoverLinkedRoutes( {
			siteUrl: 'https://www.wix.com/demone2/nimbus-commute',
			initialUrls: [ 'https://www.wix.com/website/templates' ],
			loadLinks,
			maxPages: 1,
		} );

		expect( result.urls ).toEqual( [
			'https://www.wix.com/demone2/nimbus-commute',
			'https://www.wix.com/demone2/nimbus-commute/privacy-policy',
			'https://www.wix.com/demone2/nimbus-commute/accessibility-statement',
		] );
	} );
} );

describe( 'resolveCanonicalSiteUrl', () => {
	it( 'takes the origin from a resolved URL when the input host redirects', () => {
		// blacksheepbikes.com -> www.blacksheepbikes.com: the sitemap's own URLs are already on the
		// real host, so passing the bare input straight to discoverLinkedRoutes rejected every one of
		// them as off-origin.
		expect(
			resolveCanonicalSiteUrl( 'https://blacksheepbikes.com', [
				'https://www.blacksheepbikes.com/about',
				'https://www.blacksheepbikes.com/pricing',
			] )
		).toBe( 'https://www.blacksheepbikes.com/' );
	} );

	it( 'keeps the operator-supplied path for a path-hosted site', () => {
		expect(
			resolveCanonicalSiteUrl( 'https://www.wix.com/demone2/nimbus-commute', [
				'https://www.wix.com/demone2/nimbus-commute/privacy-policy',
			] )
		).toBe( 'https://www.wix.com/demone2/nimbus-commute' );
	} );

	it( 'falls back to the input URL untouched when there are no resolved URLs yet', () => {
		expect( resolveCanonicalSiteUrl( 'https://blacksheepbikes.com', [] ) ).toBe(
			'https://blacksheepbikes.com'
		);
	} );

	it( 'loads a page that stalled once again, and stops at the first that stays unreachable', async () => {
		const calls: string[] = [];
		const loadLinks = async ( url: string ) => {
			const path = new URL( url ).pathname;
			calls.push( path );
			if ( path === '/' ) return [ '/stalled', '/dead', '/dead-too' ];
			if ( path === '/stalled' && calls.filter( ( call ) => call === path ).length > 1 ) return [ '/only-linked-there' ];
			throw new Error( 'Timeout 15000ms exceeded' );
		};
		const result = await discoverLinkedRoutes( { siteUrl: 'https://example.com/', initialUrls: [], loadLinks, maxPages: 4 } );
		expect( result.urls ).toContain( 'https://example.com/only-linked-there' );
		expect( result.failures.map( ( { url } ) => new URL( url ).pathname ) ).toEqual( [ '/dead', '/dead-too' ] );
		expect( calls ).toEqual( [ '/', '/stalled', '/dead', '/dead-too', '/stalled', '/dead' ] );
	} );
} );
