import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { expect, it } from 'vitest';
import { exportWebsiteCapture } from '../../lib/capture-export.js';
import { wixAdapter } from './index.js';

const origin = 'https://blog.example';
const link = ( slug: string, name: string ) => `<li><a href="${ origin }/blog/categories/${ slug }">${ name }</a></li>`;
const menu = `<nav aria-label="Blog"><ul aria-label="Blog">${ link( 'news', 'NEWS' ) }${ link( 'unused', 'UNUSED' ) }</ul></nav>`;
const page = ( title: string, body: string ) => `<!doctype html><html><head><title>${ title }</title></head><body>${ menu }<main><h1>${ title }</h1>${ body }</main></body></html>`;

it( 'declares the categories each captured post states, not those the blog menu lists', () => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'wix-categories-' ) );
	try {
		mkdirSync( join( outputDir, 'screenshots' ) );
		// The label is translated with the site, and each responsive copy repeats the list.
		const list = `<ul aria-label="Kategorien">${ link( 'news', 'News &amp; Views' ) }${ link( 'trips', 'Trips' ) }</ul>`;
		const pages: Record<string, string> = {
			'/': page( 'Home', '<p>Welcome</p>' ),
			'/post/first': page( 'First', `<p>One</p>${ list }${ list }` ),
			'/post/second': page( 'Second', '<p>Two</p>' ),
			'/blog/categories/trips': page( 'Trips', `<a href="${ origin }/post/first">First</a>` ),
		};
		const entries = Object.fromEntries( Object.entries( pages ).map( ( [ path, html ], i ) => {
			writeFileSync( join( outputDir, `screenshots/${ i }.html` ), html );
			return [ origin + path, { slug: `p${ i }`, html: `screenshots/${ i }.html`, capturedAt: new Date().toISOString() } ];
		} ) );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		exportWebsiteCapture( { outputDir, sourceUrl: `${ origin }/`, platform: 'wix', summary: {}, failures: [], postCategories: wixAdapter.postCategories } );

		const read = ( path: string ) => readFileSync( join( outputDir, 'website', path ), 'utf8' );
		const index = JSON.parse( read( 'content-index.json' ) );
		const generated = index.terms[ 0 ].path;
		expect( index.posts ).toEqual( [ { permalink: `${ origin }/post/first`, kind: 'post', categories: [ 'News & Views', 'Trips' ], path: '/post/first/index.html' } ] );
		expect( index.terms ).toEqual( [
			{ name: 'News & Views', kind: 'term-archive', taxonomy: 'category', sourceUrl: `${ origin }/blog/categories/news`, path: generated, generated: true },
			{ name: 'Trips', kind: 'term-archive', taxonomy: 'category', sourceUrl: `${ origin }/blog/categories/trips`, path: '/blog/categories/trips/index.html' },
		] );
		// The archive nobody captured lists its post, and the post's label leads to it.
		expect( cheerio.load( read( generated ) )( 'main a' ).attr( 'href' ) ).toBe( '/post/first/index.html' );
		expect( cheerio.load( read( 'post/first/index.html' ) )( 'main ul a' ).first().attr( 'href' ) ).toBe( generated );
	} finally { rmSync( outputDir, { recursive: true, force: true } ); }
} );
