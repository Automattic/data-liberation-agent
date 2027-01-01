import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { allocateCaptureRoutes, EntrypointNotCapturedError, type RouteEntry } from './capture-export-routes.js';
import { SIGN_IN_GATE_FAILURE } from './access-gate.js';
import { routeTimeoutDiagnostic } from './capture-time-budget.js';
import { squarespaceAdapter } from '../adapters/squarespace/index.js';

const dirs: string[] = [];
afterEach( () => {
	for ( const dir of dirs.splice( 0 ) ) rmSync( dir, { recursive: true, force: true } );
} );

function entry( dir: string, filename: string, url: string, html: string ): RouteEntry {
	const htmlPath = join( dir, filename );
	writeFileSync( htmlPath, html );
	return { url, htmlPath, sourceData: [] };
}

describe( 'capture export route stage', () => {
	it( 'maps a static query alias to the retained file with its query, without putting the query on the receipt path', () => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-static-alias-' ) ); dirs.push( dir );
		const home = entry( dir, 'root.html', 'https://example.com/', '<h1>Home</h1>' );
		const contact = entry( dir, 'contact.html', 'https://example.com/contact.html', '<h1>Contact</h1>' );
		const url = `${ contact.url }?room=x`;
		const { canonicalRouteAliases, duplicateRoutes, routePathOf } = allocateCaptureRoutes( [ home, contact ], home.url, [], [], [ { url, canonicalUrl: contact.url, staticFiles: true, renderedContent: true } ] );
		const path = routePathOf( contact.url );
		expect( canonicalRouteAliases.get( url ) ).toBe( `${ path }?room=x` );
		expect( duplicateRoutes ).toEqual( [ { url, canonicalUrl: contact.url, path: `website/${ path }`, renderedContent: true } ] );
	} );
	it( 'proves canonical aliases despite adapter-declared asset version skew, but keeps content differences', () => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-loader-alias-' ) ); dirs.push( dir );
		const body = ( version: number, content = 'Welcome' ) => `<main data-content="${ content }" data-block-css='["https://definitions.sqspcdn.com/website-component-definition/text_${ version }.css"]' data-block-scripts='["https://definitions.sqspcdn.com/website-component-definition/text_${ version }.js"]'><h1>Home</h1></main>`;
		const home = entry( dir, 'root.html', 'https://example.com/', body( 1061 ) );
		const alias = { ...entry( dir, 'home.html', 'https://example.com/home', body( 1062 ) ), canonicalUrl: home.url, canonicalLinkUrl: home.url };
		const distinct = { ...entry( dir, 'different.html', 'https://example.com/different', body( 1062, 'Different' ) ), canonicalUrl: home.url, canonicalLinkUrl: home.url };
		const entries = [ home, alias, distinct ];
		// No platform declaration: even URL-valued attributes remain content by default.
		expect( allocateCaptureRoutes( entries, home.url, [] ).duplicateRoutes ).toEqual( [] );
		for ( const ordered of [ entries, [ ...entries ].reverse() ] ) {
			const routes = allocateCaptureRoutes( ordered, home.url, [], [], [], squarespaceAdapter.nonContentAttributes );
			expect( routes.duplicateRoutes ).toEqual( [ { url: alias.url, canonicalUrl: home.url, path: 'website/index.html' } ] );
			expect( routes.canonicalRouteAliases.get( alias.url ) ).toBe( 'index.html' );
			expect( routes.retainedEntries.map( route => route.url ).sort() ).toEqual( [ home.url, distinct.url ].sort() );
		}
	} );

	it( 'folds identical case variants and allocates distinct content around case-folded reservations', () => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-case-routes-' ) ); dirs.push( dir );
		const home = entry( dir, 'home.html', 'https://example.com/', '<h1>Home</h1>' );
		const seminar = entry( dir, 'one.html', 'https://example.com/seminars/particle', '<h1>Seminar</h1>' );
		const alias = entry( dir, 'two.html', 'https://example.com/seminars/Particle', '<h1>Seminar</h1>' );
		const different = entry( dir, 'three.html', 'https://example.com/SEMINARS/PARTICLE', '<h1>Other seminar</h1>' );
		const reserved = entry( dir, 'four.html', 'https://example.com/SEMINARS/PARTICLE/INDEX-2.HTML', '<h1>Reserved</h1>' );
		const entries = [ home, seminar, alias, different, reserved ];
		const stage = allocateCaptureRoutes( entries, home.url, [] );
		const reversed = allocateCaptureRoutes( [ ...entries ].reverse(), home.url, [] );
		expect( entries.map( item => stage.routePathOf( item.url ) ) ).toEqual( entries.map( item => reversed.routePathOf( item.url ) ) );
		expect( stage.duplicateRoutes ).toHaveLength( 1 );
		expect( stage.routePathOf( alias.url ) ).toBe( stage.routePathOf( seminar.url ) );
		expect( stage.duplicateRoutes[ 0 ].path ).toBe( `website/${ stage.routePathOf( seminar.url ) }` );
		expect( stage.canonicalRouteAliases.get( stage.duplicateRoutes[ 0 ].url ) ).toBe( stage.routePathOf( seminar.url ) );
		const paths = stage.retainedEntries.map( item => stage.routePathOf( item.url ).toLowerCase() );
		expect( new Set( paths ).size ).toBe( 4 );
		expect( stage.pathDiagnostics ).toEqual( [] );
	} );
	it( 'allocates independent nonquery collisions deterministically around authored files and directories', () => {
		mkdirSync('.tmp-test', {recursive: true});
		const dir = mkdtempSync(join('.tmp-test', 'liberation-document-collisions-')); dirs.push(dir);
		const home = entry(dir, 'home.html', 'https://example.com/', '<h1>Home</h1>');
		const article = entry(dir, 'article.html', 'https://example.com/article', '<h1>Without slash</h1>');
		const directory = entry(dir, 'directory.html', 'https://example.com/article/', '<h1>Directory</h1>');
		const defaultDocument = entry(dir, 'default.html', 'https://example.com/article/index.html', '<h1>Default document</h1>');
		const reservedFile = entry(dir, 'reserved.html', 'https://example.com/article/index-2.html', '<h1>Authored file</h1>');
		const reservedDirectory = entry(dir, 'child.html', 'https://example.com/article/index-3.html/child', '<h1>Authored child</h1>');
		const entries = [home, article, directory, defaultDocument, reservedFile, reservedDirectory];
		const first = allocateCaptureRoutes(entries, home.url, [{url: 'https://example.com/old/', target: directory.url}]);
		const reverse = allocateCaptureRoutes([...entries].reverse(), home.url, []);
		expect(entries.map(({url}) => first.routePathOf(url))).toEqual(entries.map(({url}) => reverse.routePathOf(url)));
		expect(new Set(entries.map(({url}) => first.routePathOf(url))).size).toBe(6);
		expect(first.routePathOf(article.url)).toBe('article/index.html');
		expect(first.routePathOf(directory.url)).toBe('article/index-4.html');
		expect(first.routePathOf(defaultDocument.url)).toBe('article/index-5.html');
		expect(first.canonicalRouteAliases.get('https://example.com/old/')).toBe('article/index-4.html');
		const selected = allocateCaptureRoutes(entries, directory.url, []);
		expect(selected.entrypointEntry).toBe(directory);
		expect(selected.routePathOf(directory.url)).toBe('article/index.html');
		expect(selected.routePathOf(article.url)).not.toBe('article/index.html');
	});
	it( 'keeps distinct self-canonical addresses while binding explicit aliases and exact redirect targets', () => {
		mkdirSync('.tmp-test', {recursive: true});
		const dir = mkdtempSync(join('.tmp-test', 'liberation-canonical-collisions-')); dirs.push(dir);
		const home = entry(dir, 'home.html', 'https://example.com/', '<h1>Home</h1>');
		const article = {...entry(dir, 'article.html', 'https://example.com/article', '<h1>Without slash</h1>'), canonicalUrl: 'https://example.com/article'};
		const directory = {...entry(dir, 'directory.html', 'https://example.com/article/', '<h1>Directory</h1>'), canonicalUrl: 'https://example.com/article/'};
		const alias = {...entry(dir, 'alias.html', 'https://example.com/article/?ref=nav', '<h1>Directory</h1>'), canonicalUrl: directory.url};
		const routes = allocateCaptureRoutes([home, article, directory, alias], home.url, [{url: 'https://example.com/old/', target: `${directory.url}#deep`}]);
		expect(routes.retainedEntries).toEqual([home, article, directory]);
		expect(routes.routePathOf(article.url)).not.toBe(routes.routePathOf(directory.url));
		expect(routes.routePathOf(alias.url)).toBe(routes.routePathOf(directory.url));
		expect(routes.canonicalRouteAliases.get('https://example.com/old/')).toBe(`${routes.routePathOf(directory.url)}#deep`);
		expect(routes.canonicalRouteAliases.get(alias.url)).toBe(routes.routePathOf(directory.url));
	});
	it( 'allocates distinct query routes deterministically without claiming authored filenames', () => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-query-routes-' ) );
		dirs.push( dir );
		const home = entry( dir, 'home.html', 'https://example.com/', '<h1>Home</h1>' );
		const base = entry( dir, 'base.html', 'https://example.com/catalog/', '<h1>All</h1>' );
		const red = entry( dir, 'red.html', 'https://example.com/catalog/?color=red', '<h1>Red</h1>' );
		const blue = entry( dir, 'blue.html', 'https://example.com/catalog/?color=blue%26green', '<h1>Blue</h1>' );
		const authored = entry( dir, 'authored.html', 'https://example.com/catalog/index-query-1.html', '<h1>Authored</h1>' );
		const entries = [ home, red, blue, base, authored ];
		const first = allocateCaptureRoutes( entries, home.url, [
			{ url: 'https://example.com/catalog/?old=red', target: red.url },
		] );
		const second = allocateCaptureRoutes( [ ...entries ].reverse(), home.url, [] );
		const paths = entries.map( ( { url } ) => first.routePathOf( url ) );
		expect( paths ).toEqual( entries.map( ( { url } ) => second.routePathOf( url ) ) );
		expect( new Set( paths ).size ).toBe( entries.length );
		expect( first.routePathOf( base.url ) ).toBe( 'catalog/index.html' );
		expect( first.routePathOf( authored.url ) ).toBe( 'catalog/index-query-1.html' );
		expect( first.canonicalRouteAliases.get( 'https://example.com/catalog/?old=red' ) ).toBe( first.routePathOf( red.url ) );
		expect( first.portableRedirects ).toEqual( [] );
	} );

	it( 'uses a safe query slug for query renditions and falls back when its path is reserved', () => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-query-slug-' ) ); dirs.push( dir );
		const home = entry( dir, 'home.html', 'https://example.com/', '<h1>Home</h1>' );
		const listing = entry( dir, 'listing.html', 'https://example.com/blog', '<h1>Listing</h1>' );
		const alpha = entry( dir, 'alpha.html', 'https://example.com/blog?post=alpha', '<h1>Alpha</h1>' );
		const beta = entry( dir, 'beta.html', 'https://example.com/blog?post=beta', '<h1>Beta</h1>' );
		const collision = entry( dir, 'existing.html', 'https://example.com/blog/alpha', '<h1>Existing</h1>' );
		const page = entry( dir, 'page.html', 'https://example.com/blog?page=2', '<h1>Page two</h1>' );
		const routes = allocateCaptureRoutes( [ home, listing, alpha, beta, collision, page ], home.url, [] );
		expect( routes.routePathOf( page.url ) ).toMatch( /^blog\/index-query-\d+\.html$/ );
		expect( routes.routePathOf( beta.url ) ).toBe( 'blog/beta/index.html' );
		expect( routes.routePathOf( alpha.url ) ).not.toBe( 'blog/alpha/index.html' );
		expect( routes.routePathOf( collision.url ) ).toBe( 'blog/alpha/index.html' );
	} );

	it( 'exports server-script routes and their query renditions as HTML files', () => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-server-script-routes-' ) ); dirs.push( dir );
		// Issue #975: a PHP site whose documents live at `/index.php?r=…&id=N`
		// must not export `.php` files; static hosts refuse to import them.
		const table = [
			{ url: 'https://example.com/', path: 'index.html' },
			{ url: 'https://example.com/index.php', path: 'index.php/index.html' },
			{ url: 'https://example.com/index.php?r=a&id=1', path: 'index.php/index-query-1.html' },
			{ url: 'https://example.com/index.php?r=a&id=2', path: 'index.php/index-query-2.html' },
			{ url: 'https://example.com/about.php', path: 'about.php/index.html' },
		];
		const entries = table.map( ( { url }, index ) => entry( dir, `page-${ index }.html`, url, `<h1>Page ${ index }</h1>` ) );
		const first = allocateCaptureRoutes( entries, 'https://example.com/', [] );
		const reverse = allocateCaptureRoutes( [ ...entries ].reverse(), 'https://example.com/', [] );
		const allocated = table.map( ( { url } ) => first.routePathOf( url ) );
		expect( allocated ).toEqual( table.map( ( { path } ) => path ) );
		expect( allocated ).toEqual( table.map( ( { url } ) => reverse.routePathOf( url ) ) );
		expect( allocated.every( ( path ) => /\.html$/.test( path ) ) ).toBe( true );
		expect( new Set( allocated ).size ).toBe( table.length );
		expect( first.pathDiagnostics ).toEqual( [] );
		expect( first.retainedEntries.map( ( { url } ) => url ) ).toEqual( table.map( ( { url } ) => url ) );
	} );

	it( 'selects a query entrypoint without confusing it with other root query pages', () => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-query-home-' ) );
		dirs.push( dir );
		const en = entry( dir, 'en.html', 'https://example.com/?lang=en', '<h1>English</h1>' );
		const fr = entry( dir, 'fr.html', 'https://example.com/?lang=fr', '<h1>French</h1>' );
		const routes = allocateCaptureRoutes( [ fr, en ], en.url, [] );
		expect( routes.entrypointEntry ).toBe( en );
		expect( routes.routePathOf( en.url ) ).toBe( 'index.html' );
		expect( routes.routePathOf( fr.url ) ).not.toBe( 'index.html' );
		const base = entry( dir, 'base.html', 'https://example.com/', '<h1>Default language</h1>' );
		const withBase = allocateCaptureRoutes( [ fr, base, en ], en.url, [] );
		expect( withBase.routePathOf( en.url ) ).toBe( 'index.html' );
		expect( withBase.routePathOf( base.url ) ).not.toBe( 'index.html' );
	} );

	describe( 'path collisions', () => {
		// `/index.html` is a content alias of `/`, and `/?ref=nav` declares
		// `/index.html` canonical. All three need website/index.html, but `/` and
		// `/?ref=nav` do not prove they are the same page.
		const homeRoutes = () => {
			mkdirSync( '.tmp-test', { recursive: true } );
			const dir = mkdtempSync( join( '.tmp-test', 'liberation-path-collision-' ) ); dirs.push( dir );
			const home = entry( dir, 'home.html', 'https://example.com/', '<h1>Home</h1>' );
			const defaultDocument = entry( dir, 'default.html', 'https://example.com/index.html', '<h1>Home</h1>' );
			const tracked = { ...entry( dir, 'tracked.html', 'https://example.com/?ref=nav', '<h1>Tracked</h1>' ), canonicalUrl: defaultDocument.url };
			return { home, defaultDocument, tracked };
		};

		it( 'keeps the first claimant, drops the colliding route with a finding, and is independent of capture order', () => {
			const { home, defaultDocument, tracked } = homeRoutes();
			for ( const entries of [ [ home, defaultDocument, tracked ], [ tracked, defaultDocument, home ] ] ) {
				const routes = allocateCaptureRoutes( entries, home.url, [ { url: 'https://example.com/old', target: tracked.url } ] );
				expect( routes.retainedEntries ).toEqual( [ home ] );
				expect( routes.duplicateRoutes.map( ( { url } ) => url ) ).toEqual( [ defaultDocument.url ] );
				expect( routes.pathDiagnostics ).toEqual( [ {
					code: 'route_path_collision', url: tracked.url, reason: `website/index.html is already claimed by ${ home.url }`,
					unit: 'route', severity: 'error', path: 'website/index.html',
				} ] );
				// A redirect to the dropped route is a redirect to a page that was not exported.
				expect( routes.missingRedirectTargets ).toEqual( [ {
					code: 'route_capture_failed', url: 'https://example.com/old',
					reason: `redirects to ${ tracked.url }, which was dropped: website/index.html is already claimed by ${ home.url }`,
				} ] );
			}
		} );

		it( 'lets the entrypoint win a collision it would otherwise lose', () => {
			const { home, defaultDocument, tracked } = homeRoutes();
			const routes = allocateCaptureRoutes( [ home, defaultDocument, tracked ], tracked.url, [] );
			expect( routes.entrypointEntry ).toBe( tracked );
			expect( routes.retainedEntries ).toEqual( [ tracked ] );
			expect( routes.routePathOf( tracked.url ) ).toBe( 'index.html' );
			expect( routes.pathDiagnostics.map( ( { url, path } ) => [ url, path ] ) ).toEqual( [ [ home.url, 'website/index.html' ] ] );
		} );

		it( 'drops routes that need a directory another route holds as a file', () => {
			mkdirSync( '.tmp-test', { recursive: true } );
			const dir = mkdtempSync( join( '.tmp-test', 'liberation-file-directory-' ) ); dirs.push( dir );
			const home = entry( dir, 'home.html', 'https://example.com/', '<h1>Home</h1>' );
			const file = entry( dir, 'file.html', 'https://example.com/docs.html', '<h1>Docs</h1>' );
			const guide = entry( dir, 'guide.html', 'https://example.com/docs.html/guide/', '<h1>Guide</h1>' );
			const guideDefault = entry( dir, 'guide-default.html', 'https://example.com/docs.html/guide/index.html', '<h1>Guide default</h1>' );
			const routes = allocateCaptureRoutes( [ guideDefault, guide, file, home ], home.url, [] );
			expect( routes.retainedEntries ).toEqual( [ home, file ] );
			expect( routes.pathDiagnostics.map( ( { url, path, reason } ) => [ url, path, reason ] ) ).toEqual( [
				[ guide.url, 'website/docs.html/guide/index.html', `website/docs.html/guide/index.html needs website/docs.html as a directory, which is the page of ${ file.url }` ],
				[ guideDefault.url, 'website/docs.html/guide/index.html', `website/docs.html/guide/index.html needs website/docs.html as a directory, which is the page of ${ file.url }` ],
			] );
		} );
	} );

	it( 'collapses canonical aliases of a query rendition onto its allocated path', () => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-query-canonical-' ) );
		dirs.push( dir );
		const home = entry( dir, 'home.html', 'https://example.com/', '<h1>Home</h1>' );
		const base = entry( dir, 'base.html', 'https://example.com/catalog/', '<h1>All</h1>' );
		const red = entry( dir, 'red.html', 'https://example.com/catalog/?tag=red', '<h1>Red</h1>' );
		const alias = { ...entry( dir, 'alias.html', `${ red.url }&ref=nav`, '<h1>Red</h1>' ), canonicalUrl: red.url };
		alias.sourceData = [
			{ type: 'application/ld+json', json: '{"@type":"WebPage"}' },
			{ type: 'application/json', key: 'collections', json: '{"schema":"source/collections/v1","collections":[]}' },
		];
		const routes = allocateCaptureRoutes( [ home, base, red, alias ], home.url, [] );
		expect( routes.routePathOf( alias.url ) ).toBe( routes.routePathOf( red.url ) );
		expect( routes.retainedEntries ).toEqual( [ home, base, red ] );
		expect( routes.duplicateSourceData ).toEqual( [ { claimed: red, sourceData: alias.sourceData } ] );
		expect( routes.duplicateRoutes ).toEqual( [ { url: alias.url, canonicalUrl: red.url, path: `website/${ routes.routePathOf( red.url ) }` } ] );
	} );

	it( 'retains a canonical query alias when it is the selected entrypoint', () => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-query-alias-' ) );
		dirs.push( dir );
		const base = entry( dir, 'base.html', 'https://example.com/', '<h1>Home</h1>' );
		const alias = { ...entry( dir, 'alias.html', 'https://example.com/?ref=nav', '<h1>Home</h1>' ), canonicalUrl: base.url };
		const routes = allocateCaptureRoutes( [ base, alias ], alias.url, [] );
		expect( routes.retainedEntries ).toEqual( [ alias ] );
		expect( routes.duplicateRoutes ).toEqual( [ { url: base.url, canonicalUrl: alias.url, path: 'website/index.html' } ] );
	} );

	it( 'collapses a directory and its default document with self-links and self-canonicals', () => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-directory-index-' ) );
		dirs.push( dir );
		// Issue #2022: one document captured at `/` and `/index.html`; a head
		// script ran only at `/`, so every capture node id is shifted by one.
		const body = ( first: number, path = '/index.html' ) => `<header data-blocks-engine-node-id="n${ first }"><a href="${ path }#home" data-blocks-engine-node-id="n${ first + 1 }">Home</a><a href="${ path }#trainingen">Trainingen</a></header>`;
		const root = { ...entry( dir, 'root.html', 'https://example.com/', `<html><head><link rel="canonical" href="https://example.com"><meta name="hint"></head><body>${ body( 4, '/' ) }</body></html>` ), canonicalUrl: 'https://example.com', canonicalLinkUrl: 'https://example.com' };
		const defaultDocument = { ...entry( dir, 'default.html', 'https://example.com/index.html', `<html><head><link rel="canonical" href="https://example.com/index.html"></head><body>${ body( 3 ) }</body></html>` ), canonicalUrl: 'https://example.com/index.html', canonicalLinkUrl: 'https://example.com/index.html' };
		const about = entry( dir, 'about.html', 'https://example.com/about.html', `<html><body>${ body( 3 ) }<main>About</main></body></html>` );
		for ( const entries of [ [ root, defaultDocument, about ], [ about, defaultDocument, root ] ] ) {
			const routes = allocateCaptureRoutes( entries, root.url, [] );
			expect( routes.retainedEntries ).toEqual( [ root, about ] );
			expect( routes.routePathOf( defaultDocument.url ) ).toBe( 'index.html' );
			expect( routes.canonicalRouteAliases.get( defaultDocument.url ) ).toBe( 'index.html' );
			expect( routes.duplicateRoutes ).toEqual( [ { url: defaultDocument.url, canonicalUrl: root.url, path: 'website/index.html' } ] );
			expect( routes.pathDiagnostics ).toEqual( [] );
		}
	} );

	it( 'collapses a second homepage path that the homepage names as its own address', () => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-homepage-alias-' ) );
		dirs.push( dir );
		// A site builder serves one homepage at `/` and `/home.html`; both
		// documents say their address is `/home.html` (og:url, no rel=canonical),
		// and the navigation links Home to `/home.html`.
		const page = ( first: number, main = 'Welcome' ) => `<html><head><meta property="og:url" content="https://example.com/home.html"></head><body><nav data-blocks-engine-node-id="n${ first }"><li class="active"><a href="home.html">Home</a></li><li><a href="about.html">About</a></li></nav><main>${ main }</main></body></html>`;
		const root = { ...entry( dir, 'root.html', 'https://example.com/', page( 4 ) ), canonicalUrl: 'https://example.com/home.html' };
		const home = { ...entry( dir, 'home.html', 'https://example.com/home.html', page( 3 ) ), canonicalUrl: 'https://example.com/home.html' };
		const about = entry( dir, 'about.html', 'https://example.com/about.html', page( 3, 'About' ) );
		for ( const entries of [ [ root, home, about ], [ about, home, root ] ] ) {
			const routes = allocateCaptureRoutes( entries, root.url, [] );
			expect( routes.retainedEntries ).toEqual( [ root, about ] );
			expect( routes.routePathOf( home.url ) ).toBe( 'index.html' );
			expect( routes.canonicalRouteAliases.get( home.url ) ).toBe( 'index.html' );
			expect( routes.duplicateRoutes ).toEqual( [ { url: home.url, canonicalUrl: root.url, path: 'website/index.html' } ] );
		}
		// The named address is only a candidate: different content stays its own page.
		const changed = { ...home, htmlPath: entry( dir, 'changed.html', home.url, page( 3, 'Other' ) ).htmlPath };
		expect( allocateCaptureRoutes( [ root, changed, about ], root.url, [] ).retainedEntries ).toEqual( [ root, changed, about ] );
		// Identical content alone, without the homepage naming that address, is not proof.
		const unnamed = { ...root, canonicalUrl: undefined };
		expect( allocateCaptureRoutes( [ unnamed, home, about ], root.url, [] ).retainedEntries ).toEqual( [ unnamed, home, about ] );
	} );

	it.each( [
		[ '#home', 'index.html#home', true ],
		[ '/section/#home', 'https://example.com/section/index.html#home', true ],
		[ '#home', 'index.html#other', false ],
		[ '#home', 'index.html?other#home', false ],
		[ '#home', 'https://other.example/section/index.html#home', false ],
	] )( 'compares default-document link targets %s and %s (alias: %s)', ( directoryHref, defaultHref, alias ) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-default-links-' ) );
		dirs.push( dir );
		const directory = entry( dir, 'directory.html', 'https://example.com/section/', `<a href="${ directoryHref }">Home</a>` );
		const defaultDocument = entry( dir, 'default.html', 'https://example.com/section/index.html', `<a href="${ defaultHref }">Home</a>` );
		const routes = allocateCaptureRoutes( [ directory, defaultDocument ], directory.url, [] );
		expect( routes.retainedEntries ).toEqual( alias ? [ directory ] : [ directory, defaultDocument ] );
	} );

	it( 'returns the selected entrypoint document for later media selection and preserves redirects to allocated pages', () => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-route-stage-' ) );
		dirs.push( dir );
		const root = entry( dir, 'root.html', 'https://example.com/', '<h1>Home</h1>' );
		const defaultDocument = entry( dir, 'default.html', 'https://example.com/index.html', '<h1>Different</h1>' );
		const routes = allocateCaptureRoutes( [ defaultDocument, root ], root.url, [
			{ url: 'https://example.com/old', target: defaultDocument.url },
		] );
		expect( routes.entrypointEntry ).toBe( root );
		expect( routes.entrypointUrl ).toBe( root.url );
		expect( routes.retainedEntries ).toEqual( [ root, defaultDocument ] );
		expect( routes.routePathOf( root.url ) ).toBe( 'index.html' );
		expect( routes.routePathOf( defaultDocument.url ) ).toBe( 'index-2.html' );
		expect( routes.canonicalRouteAliases.get( 'https://example.com/old' ) ).toBe( 'index-2.html' );
		expect( routes.portableRedirects ).toEqual( [ { from: '/old', to: '/index-2.html' } ] );
		expect( routes.duplicateRoutes ).toEqual( [
			{ url: 'https://example.com/old', canonicalUrl: defaultDocument.url, path: 'website/index-2.html' },
		] );
	} );
} );

describe( 'entrypoint failure reporting', () => {
	const sourceUrl = 'https://example.com/';

	it.each( [
		[ 'desktop/goto: HTTP 401; mobile/goto: HTTP 401', 'login_required' ],
		[ `desktop/content: ${ SIGN_IN_GATE_FAILURE }`, 'sign_in_page' ],
		[ 'desktop/goto: HTTP 403', 'http_forbidden' ],
		[ 'desktop/goto: HTTP 403; blocked: cloudflare', 'security_service_rejection' ],
		[ 'desktop/goto: HTTP 403; challenge: cf-mitigated=challenge', 'security_service_rejection' ],
		[ 'HTTP 404', 'http_not_found' ],
		[ 'desktop/goto: HTTP 410', 'http_not_found' ],
		[ 'desktop/goto: HTTP 502', 'http_server_error' ],
		[ 'desktop/goto: Not an HTML document (application/pdf)', 'non_html' ],
		[ 'desktop/goto: route.fetch: getaddrinfo ENOTFOUND example.com', 'dns_failure' ],
		[ 'desktop/goto: page.goto: net::ERR_NAME_NOT_RESOLVED at https://example.com/', 'dns_failure' ],
		[ 'desktop/goto: route.fetch: connect ECONNREFUSED 127.0.0.1:8080', 'connection_refused' ],
		[ 'desktop/goto: route.fetch: read ECONNRESET', 'connection_dropped' ],
		[ 'desktop/goto: route.fetch: socket hang up', 'connection_dropped' ],
		[ 'desktop/goto: page.goto: net::ERR_CONNECTION_CLOSED at https://example.com/', 'connection_dropped' ],
		[ 'desktop/goto: route.fetch: certificate has expired', 'certificate_error' ],
		[ 'desktop/goto: page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://example.com/', 'certificate_error' ],
		[ 'desktop/goto: route.fetch: Timeout 29990ms exceeded.', 'timeout' ],
		[ 'desktop/goto: Source navigation time budget exhausted', 'timeout' ],
		[ routeTimeoutDiagnostic( sourceUrl, 60000, { phase: 'settle' } ).reason, 'timeout' ],
		[ 'desktop/goto: page.goto: net::ERR_ABORTED at https://example.com/ETIMEDOUT', 'unknown' ],
		[ 'desktop/goto: route.fetch: body length mismatch', 'unknown' ],
		[ 'capture completed without producing page HTML', 'unknown' ],
	] )( 'reports the stable cause for %s', ( reason, cause ) => {
		const capture = () => allocateCaptureRoutes( [], sourceUrl, [], [ { code: 'route_capture_failed', url: sourceUrl, reason } ] );
		expect( capture ).toThrow( EntrypointNotCapturedError );
		expect( capture ).toThrow( expect.objectContaining( { code: 'entrypoint_not_captured', evidence: { sourceUrl, cause } } ) );
	} );

	function stage( name: string ) {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', name ) );
		dirs.push( dir );
		return dir;
	}

	it( 'names the recorded capture failure when the source URL produced no page', () => {
		const dir = stage( 'data-blocks-engine-capture-entrypoint-failed-' );
		const about = entry( dir, 'about.html', 'https://example.com/about/', '<h1>About</h1>' );
		expect( () => allocateCaptureRoutes( [ about ], 'https://example.com/', [], [
			{ code: 'route_capture_failed', url: 'https://example.com/', reason: 'desktop/goto: HTTP 403; mobile/goto: HTTP 403' },
		] ) ).toThrow( 'Source homepage https://example.com/ was not captured: desktop/goto: HTTP 403; mobile/goto: HTTP 403' );
	} );

	it( 'adds guidance when the source security service refused the homepage', () => {
		const dir = stage( 'data-blocks-engine-capture-entrypoint-blocked-' );
		const about = entry( dir, 'about.html', 'https://example.com/about/', '<h1>About</h1>' );
		expect( () => allocateCaptureRoutes( [ about ], 'https://example.com/', [], [
			{ code: 'route_capture_failed', url: 'https://example.com/', reason: 'desktop/goto: HTTP 403; blocked: cloudflare; mobile/goto: HTTP 403; blocked: cloudflare' },
		] ) ).toThrow( 'Source homepage https://example.com/ was not captured: desktop/goto: HTTP 403; blocked: cloudflare; mobile/goto: HTTP 403; blocked: cloudflare. The source\'s security service refused the request, so its content could not be captured. Try a publicly accessible URL or provide a supported HTML capture.' );
	} );

	it( 'matches the recorded failure by document identity, not by exact string', () => {
		const dir = stage( 'data-blocks-engine-capture-entrypoint-identity-' );
		const about = entry( dir, 'about.html', 'https://example.com/about/', '<h1>About</h1>' );
		expect( () => allocateCaptureRoutes( [ about ], 'https://example.com/', [], [
			{ code: 'route_not_found', url: 'https://example.com', reason: 'HTTP 404' },
		] ) ).toThrow( 'Source homepage https://example.com/ was not captured: HTTP 404' );
	} );

	it( 'names the route-scoped cause, not an origin-wide row that shares the homepage identity', () => {
		const dir = stage( 'data-blocks-engine-capture-entrypoint-origin-row-' );
		const about = entry( dir, 'about.html', 'https://example.com/about/', '<h1>About</h1>' );
		const pacing = 'Source requests paced at 2 req/s during one throttle episode, then recovered';
		expect( () => allocateCaptureRoutes( [ about ], 'https://example.com/', [], [
			{ code: 'source_rate_ceiling_learned', url: 'https://example.com', scope: 'origin', reason: pacing },
			routeTimeoutDiagnostic( 'https://example.com/', 60000, { phase: 'settle' } ),
		] ) ).toThrow( `Source homepage https://example.com/ was not captured: route capture deadline 60000ms: abandoned during the "settle" phase (source origin: ${ pacing })` );
		expect( () => allocateCaptureRoutes( [ about ], 'https://example.com/', [], [
			{ code: 'source_rate_ceiling_learned', url: 'https://example.com', scope: 'origin', reason: pacing },
		] ) ).toThrow( 'Capture does not identify one rendered homepage for the source URL: https://example.com/' );
	} );

	it( 'names the redirect target when the source URL redirected to a route that was not captured', () => {
		const dir = stage( 'data-blocks-engine-capture-entrypoint-redirect-' );
		const about = entry( dir, 'about.html', 'https://example.com/about/', '<h1>About</h1>' );
		expect( () => allocateCaptureRoutes(
			[ about ],
			sourceUrl,
			[ { url: sourceUrl, target: 'https://example.com/home/' } ],
			[ { code: 'route_capture_failed', url: 'https://example.com/home/', reason: 'desktop/goto: HTTP 500' } ]
		) ).toThrow( expect.objectContaining( {
			message: 'Source homepage https://example.com/ redirects to https://example.com/home/, which was not captured: desktop/goto: HTTP 500',
			evidence: { sourceUrl, cause: 'http_server_error' },
		} ) );
	} );

	it( 'adopts the captured redirect target as the homepage when the source URL redirected to it', () => {
		const dir = stage( 'data-blocks-engine-capture-entrypoint-redirect-captured-' );
		const home = entry( dir, 'home.html', 'https://example.com/home/', '<h1>Home</h1>' );
		const about = entry( dir, 'about.html', 'https://example.com/about/', '<h1>About</h1>' );
		const routes = allocateCaptureRoutes(
			[ about, home ],
			'https://example.com/',
			[ { url: 'https://example.com/', target: 'https://example.com/home/' } ],
			[]
		);
		expect( routes.entrypointUrl ).toBe( home.url );
		expect( routes.entrypointEntry ).toBe( home );
		expect( routes.routePathOf( home.url ) ).toBe( 'index.html' );
		expect( routes.retainedEntries ).toEqual( [ home, about ] );
		expect( routes.duplicateRoutes ).toEqual( [ { url: 'https://example.com/', canonicalUrl: home.url, path: 'website/index.html' } ] );
		expect( routes.canonicalRouteAliases.get( 'https://example.com/' ) ).toBe( 'index.html' );
		// The homepage file serves the source URL itself; no self-redirect rule.
		expect( routes.portableRedirects ).toEqual( [] );
	} );

	it( 'adopts a redirect target captured under its other trailing-slash spelling as the homepage', () => {
		// The site links `/en`, which the capture keeps as that route's key,
		// while the homepage redirect chain ends at `/en/`.
		const dir = stage( 'data-blocks-engine-capture-entrypoint-redirect-spelling-' );
		const home = entry( dir, 'en.html', 'https://example.com/en', '<h1>Home</h1>' );
		const about = entry( dir, 'about.html', 'https://example.com/en/about', '<h1>About</h1>' );
		const routes = allocateCaptureRoutes(
			[ about, home ],
			'https://example.com/',
			[ { url: 'https://example.com/', target: 'https://example.com/en/' } ],
			[]
		);
		expect( routes.entrypointEntry ).toBe( home );
		expect( routes.routePathOf( home.url ) ).toBe( 'index.html' );
	} );

	it( 'reports a pre-capture canonical alias exactly like a captured-then-collapsed duplicate', () => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const dir = mkdtempSync( join( '.tmp-test', 'liberation-pre-capture-alias-' ) );
		dirs.push( dir );
		const home = entry( dir, 'home.html', 'https://example.com/', '<h1>Home</h1>' );
		const base = entry( dir, 'base.html', 'https://example.com/challenge-page/12/', '<h1>Challenge</h1>' );
		const aliasUrl = 'https://example.com/challenge-page/12/?programId=12';
		// The alias was skipped before capture: only home and base were rendered.
		const routes = allocateCaptureRoutes( [ home, base ], home.url, [], [], [ { url: aliasUrl, canonicalUrl: base.url } ] );
		expect( routes.retainedEntries ).toEqual( [ home, base ] );
		expect( routes.duplicateRoutes ).toEqual( [ { url: aliasUrl, canonicalUrl: base.url, path: `website/${ routes.routePathOf( base.url ) }` } ] );
		expect( routes.canonicalRouteAliases.get( aliasUrl ) ).toBe( routes.routePathOf( base.url ) );
	} );

	it( 'keeps the generic message when nothing was recorded for the source URL', () => {
		const dir = stage( 'data-blocks-engine-capture-entrypoint-unknown-' );
		const about = entry( dir, 'about.html', 'https://example.com/about/', '<h1>About</h1>' );
		expect( () => allocateCaptureRoutes( [ about ], 'https://example.com/', [], [
			{ code: 'route_capture_failed', url: 'https://example.com/other/', reason: 'desktop/goto: HTTP 500' },
		] ) ).toThrow( 'Capture does not identify one rendered homepage for the source URL: https://example.com/' );
		expect( () => allocateCaptureRoutes( [ about ], sourceUrl, [] ) ).toThrow( expect.objectContaining( {
			message: 'Capture does not identify one rendered homepage for the source URL: https://example.com/',
			evidence: { sourceUrl, cause: 'unknown' },
		} ) );
	} );

	it( 'keeps the generic message when the source URL is ambiguous', () => {
		const dir = stage( 'data-blocks-engine-capture-entrypoint-ambiguous-' );
		const home = entry( dir, 'home.html', 'https://example.com/', '<h1>Home</h1>' );
		const anchored = entry( dir, 'anchored.html', 'https://example.com/#top', '<h1>Home</h1>' );
		expect( () => allocateCaptureRoutes( [ home, anchored ], 'https://example.com/', [], [
			{ code: 'route_capture_failed', url: 'https://example.com/', reason: 'desktop/goto: HTTP 403' },
		] ) ).toThrow( 'Capture does not identify one rendered homepage for the source URL: https://example.com/' );
	} );
} );
