import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { exportFixture } from '../../test/export-fixture.js';
import { exportWebsiteCapture } from './capture-export.js';
import { MediaStubStore } from './resume-state/index.js';
import { planPortableMediaFamilies, type PortableMediaCandidate } from './portable-media-plan.js';
import { materializePortableMedia } from './portable-media.js';
import { materializePortableResources } from './portable-resources.js';

it( 'never substitutes image bytes for failed, oversized or budget-excluded non-images', () => {
 mkdirSync( join( process.cwd(), '.tmp-test' ), { recursive: true } );
 const root = mkdtempSync( join( process.cwd(), '.tmp-test/non-image-limits-' ) );
 try {
  const localPath = join( root, 'font.woff2' );
  writeFileSync( localPath, 'verified bytes' );
  const sha256 = createHash( 'sha256' ).update( 'verified bytes' ).digest( 'hex' );
  const sourceUrl = 'https://example.com/font.woff2';
  const htmlPath = join( root, 'index.html' );
  writeFileSync( htmlPath, '<style>@font-face{src:url(/font.woff2)}</style>' );
  const candidate: PortableMediaCandidate = { sourceUrl, localPath, references: [ '/font.woff2' ], exactReferences: [ '/font.woff2' ], bytes: 14, dimension: 0,
   imageAsset: { kind: 'font', destination_owner: 'theme', source_urls: [sourceUrl], references: [], resolved_original: sourceUrl, original: {source_url:sourceUrl, content_type:'font/woff2', sha256} } };
  for ( const scenario of ['budget', 'limit', 'failure'] ) {
   const plan = planPortableMediaFamilies( scenario === 'failure' ? [] : [{family:sourceUrl, candidates:[{...candidate, bytes:scenario === 'limit' ? 10_000_000 : 14}]}], 0, htmlPath );
   const result = materializePortableMedia({websiteDir:join(root,'website'), plan, maxBytes:0, retainedReferences:new Map([[sourceUrl, ['/font.woff2']]]), failedMedia:scenario === 'failure' ? [{reason:'download', family:sourceUrl, sourceUrl, error:'failed', references:['/font.woff2'], nonImage:true}] : []});
   expect(result.assets).toEqual([]);
   expect(result.mediaReplacements.size).toBe(0);
   expect(result.unresolvedMedia).toHaveLength(1);
  }
 } finally { rmSync(root, {recursive:true, force:true}); }
});

it( 'hands collision/deduplication identities and failed-media replacements to resource fallback without mutating its seeds', () => {
	const tempRoot = join( process.cwd(), '.tmp-test' );
	mkdirSync( tempRoot, { recursive: true } );
	const root = mkdtempSync( join( tempRoot, 'portable-media-stage-' ) );
	try {
		const websiteDir = join( root, 'website' );
		mkdirSync( websiteDir );
		const candidate = ( family: string, content: string, dimension = 100 ): PortableMediaCandidate => {
			const dir = join( root, family ); mkdirSync( dir );
			const localPath = join( dir, 'same.bin' ); writeFileSync( localPath, content );
			return { sourceUrl: `https://example.test/${ family }.png`, localPath, references: [ `/${ family }.png` ], exactReferences: [ `/${ family }.png` ], bytes: Buffer.byteLength( content ), dimension };
		};
		const candidates = [ candidate( 'a', 'AAA' ), candidate( 'b', 'BBBB' ), candidate( 'dedup', 'AAA' ), candidate( 'oversize', 'x', 4000 ), candidate( 'budget', 'not-admitted' ) ];
		const htmlPath = join( root, 'page.html' );
		writeFileSync( htmlPath, '<img src="/a.png"><img src="/b.png"><img src="/dedup.png"><img src="/fallback.png">' );
		const plan = planPortableMediaFamilies( candidates.map( value => ( { family: value.sourceUrl, candidates: [ value ] } ) ), 7, htmlPath );
		const planBefore = JSON.stringify( plan );
		const retainedReferences = new Map( candidates.map( value => [ value.sourceUrl, value.references ] ) );
		const media = materializePortableMedia( {
			websiteDir, plan, maxBytes: 7, retainedReferences,
			failedMedia: [
				{ reason: 'download', family: candidates[ 0 ].sourceUrl, sourceUrl: 'https://example.test/a.png?w=800', error: 'failed sibling', references: [ '/a.png?w=800' ] },
				{ reason: 'download', family: 'https://example.test/fallback.png', sourceUrl: 'https://example.test/fallback.png', error: 'download failed', references: [ '/fallback.png' ] },
			],
		} );
		expect( JSON.stringify( plan ) ).toBe( planBefore );
		expect( media.assets.map( value => value.path ) ).toEqual( [ 'website/media/same.png', 'website/media/same-4a8d8134f29b.png' ] );
		expect( readFileSync( join( websiteDir, 'media/same.png' ), 'utf8' ) ).toBe( 'AAA' );
		expect( readFileSync( join( websiteDir, 'media/same-4a8d8134f29b.png' ), 'utf8' ) ).toBe( 'BBBB' );
		expect( media.portablePathsBySource.get( candidates[ 2 ].sourceUrl ) ).toBe( 'website/media/same.png' );
		expect( media.portableMedia ).toEqual( { selected_count: 2, selected_bytes: 7, retained_external_count: 2, blanked_count: 1, max_bytes: 7, reserved_bytes: 0 } );
		expect( media.unresolvedMedia.map( value => value.url ) ).toEqual( [ candidates[ 3 ].sourceUrl, candidates[ 4 ].sourceUrl, 'https://example.test/fallback.png' ] );
		expect( media.mediaReplacements.get( '/fallback.png' ) ).toBe( 'https://example.test/fallback.png' );
		const resources = materializePortableResources( {
			sourceRoot: root, websiteDir, entries: [ { url: 'https://example.test/', htmlPath } ],
			resourceManifest: { version: 1, resources: { 'https://example.test/fallback.png': { path: 'a/same.bin', contentType: 'image/png' } }, failures: [] },
			...media, embeddedSources: new Set(), projectEmbeddedHtml: html => html,
		} );
		expect( resources.mediaReplacements.get( '/fallback.png' ) ).toBe( '/media/same.png' );
		expect( resources.portablePathsBySource.get( 'https://example.test/fallback.png' ) ).toBe( 'website/media/same.png' );
		expect( resources.assets ).toEqual( [] );
		expect( media.mediaReplacements.get( '/fallback.png' ) ).toBe( 'https://example.test/fallback.png' );
		expect( media.portablePathsBySource.has( 'https://example.test/fallback.png' ) ).toBe( false );
	} finally { rmSync( root, { recursive: true, force: true } ); }
} );


it( 'partitions original and rendition identities by their final rewrite, including rendition-only fallback', () => {
	const tempRoot = join( process.cwd(), '.tmp-test' );
	mkdirSync( tempRoot, { recursive: true } );
	const root = mkdtempSync( join( tempRoot, 'media-ownership-' ) );
	try {
		const originalUrl = 'https://cdn.example/photo.jpg';
		const smallUrl = `${ originalUrl }?format=300w`;
		const references = [ originalUrl, smallUrl ].map( ( source_url, index ) => ( {
			kind: 'content' as const, document_url: 'https://example.com/', location: `image:${ index }:src`, source_url,
		} ) );
		const candidate = ( sourceUrl: string, bytes: string, dimension: number, urls: string[] ): PortableMediaCandidate => {
			const localPath = join( root, `${ dimension }.webp` );
			writeFileSync( localPath, bytes );
			return { sourceUrl, localPath, bytes: bytes.length, dimension, renderedDimension: 250,
				references: urls, exactReferences: urls,
				imageAsset: { kind: 'image', source_urls: urls, references: references.filter( reference => urls.includes( reference.source_url ) ),
					resolved_original: sourceUrl, local_path: localPath,
					original: { source_url: sourceUrl, content_type: 'image/webp', width: dimension, height: dimension,
						sha256: createHash( 'sha256' ).update( bytes ).digest( 'hex' ) } },
			};
		};
		const original = candidate( originalUrl, 'original bytes', 700, [ originalUrl, smallUrl ] );
		const small = candidate( smallUrl, 'small', 300, [ smallUrl ] );
		const htmlPath = join( root, 'index.html' );
		writeFileSync( htmlPath, `<img src="${ originalUrl }"><img src="${ smallUrl }">` );
		for ( const budget of [ small.bytes, 100 ] ) {
			const plan = planPortableMediaFamilies( [ { family: originalUrl, candidates: [ original, small ] } ], budget, htmlPath );
			const result = materializePortableMedia( { websiteDir: join( root, String( budget ) ), plan, maxBytes: budget,
				retainedReferences: new Map( [ [ originalUrl, [ originalUrl, smallUrl ] ] ] ), failedMedia: [] } );
			expect( result.assets ).toHaveLength( budget === 100 ? 2 : 1 );
			const urls = result.assets.flatMap( asset => asset.source_urls ?? [] );
			expect( new Set( urls ).size ).toBe( urls.length );
			expect( new Set( urls ) ).toEqual( new Set( [ originalUrl, smallUrl ] ) );
			for ( const asset of result.assets ) {
				for ( const source of asset.source_urls! ) {
					expect( result.mediaReplacements.get( source ) ).toBe( `/${ asset.path.replace( /^website\//, '' ) }` );
					expect( result.portablePathsBySource.get( source ) ).toBe( asset.path );
				}
				expect( asset.references ).toEqual( references.filter( reference => asset.source_urls!.includes( reference.source_url ) ) );
			}
		}
		// A retained responsive file with no rewritten family URL identifies
		// itself, without borrowing any of the fallback's reference evidence.
		const unserved = { ...small, references: [], exactReferences: [] };
		const plan = planPortableMediaFamilies( [ { family: originalUrl, candidates: [ original, small ] } ], 100, htmlPath );
		for ( const entry of plan.families[ 0 ].admitted ) if ( entry.candidate === small ) entry.candidate = unserved;
		const result = materializePortableMedia( { websiteDir: join( root, 'unserved' ), plan, maxBytes: 100,
			retainedReferences: new Map( [ [ originalUrl, [ originalUrl, smallUrl ] ] ] ), failedMedia: [] } );
		expect( result.assets.find( asset => asset.sourceUrl === smallUrl ) ).toMatchObject( { source_urls: [ smallUrl ], references: [] } );
	} finally { rmSync( root, { recursive: true, force: true } ); }
} );

it( 'serves a reference to an over-limit original from the largest admitted rendition of the same crop', () => {
	const tempRoot = join( process.cwd(), '.tmp-test' );
	mkdirSync( tempRoot, { recursive: true } );
	const root = mkdtempSync( join( tempRoot, 'over-limit-original-' ) );
	try {
		const candidate = ( sourceUrl: string, width: number, height: number, urls: string[] ): PortableMediaCandidate => {
			const bytes = `${ width }x${ height }`;
			const localPath = join( root, `photo-${ bytes }.jpg` );
			writeFileSync( localPath, bytes );
			return { sourceUrl, localPath, bytes: bytes.length, dimension: Math.max( width, height ), references: urls, exactReferences: urls,
				imageAsset: { kind: 'image', source_urls: urls, references: [], resolved_original: sourceUrl, local_path: localPath,
					original: { source_url: sourceUrl, content_type: 'image/jpeg', width, height, sha256: createHash( 'sha256' ).update( bytes ).digest( 'hex' ) } },
			};
		};
		// Only a stylesheet names the original, whose verified file is taller
		// than the portable dimension limit.
		const cssUrl = 'https://cdn.example/photo.jpg';
		const originalUrl = 'https://cdn.example/photo-p-2000.jpg';
		const original = candidate( originalUrl, 2000, 2292, [ originalUrl, cssUrl ] );
		const small = candidate( 'https://cdn.example/photo-p-500.jpg', 500, 573, [ 'https://cdn.example/photo-p-500.jpg' ] );
		const large = candidate( 'https://cdn.example/photo-p-1600.jpg', 1600, 1834, [ 'https://cdn.example/photo-p-1600.jpg' ] );
		const square = candidate( 'https://cdn.example/photo-square.jpg', 400, 400, [ 'https://cdn.example/photo-square.jpg' ] );
		const htmlPath = join( root, 'index.html' );
		writeFileSync( htmlPath, '' );
		const replacements = ( name: string, renditions: PortableMediaCandidate[] ) => materializePortableMedia( {
			websiteDir: join( root, name ), maxBytes: 10_000, retainedReferences: new Map(), failedMedia: [],
			plan: planPortableMediaFamilies( [ { family: originalUrl, candidates: [ original, ...renditions ] } ], 10_000, htmlPath ),
		} ).mediaReplacements;

		const sameCrop = replacements( 'same-crop', [ small, large ] );
		expect( sameCrop.get( cssUrl ) ).toBe( '/media/photo-1600x1834.jpg' );
		expect( sameCrop.get( small.sourceUrl ) ).toBe( '/media/photo-500x573.jpg' );
		// A different crop never stands in: without a same-crop rendition the original ships.
		expect( replacements( 'other-crop', [ square ] ).get( cssUrl ) ).toBe( '/media/photo-2000x2292.jpg' );
	} finally { rmSync( root, { recursive: true, force: true } ); }
} );

it( 'keeps the source URL of an image whose download failed beside a localized image', () => {
	const capture = exportFixture();
	const outputDir = capture.build();
	const failedUrl = "https://example.com/media/Happy%20Women's%20Day.jpg?w=640&q=75";
	const failedLarge = failedUrl.replace( 'w=640', 'w=1280' );
	const localUrl = 'https://cdn.example/logo.png';
	// An app-root marker the source never resolved: its own page shows a broken image.
	const absentUrl = 'https://example.com/shop/~/images/brand.svg?quality=90';
	const goneUrl = 'https://cdn.example/retired.png';
	const reference = ( url: string ) => url.replace( 'https://example.com', '' ).replace( /&/g, '&amp;' );
	capture.page( '/', `<main><h1>Home</h1><img id="failed" src="${ reference( failedUrl ) }" srcset="${ reference( failedUrl ) } 1x,\n${ reference( failedLarge ) } 2x"><img id="missing" src="https://cdn.example/lost.png"><img id="absent" src="${ absentUrl }"><img id="gone" src="${ goneUrl }" srcset="${ goneUrl } 1x"><img id="local" src="${ localUrl }" srcset="${ localUrl } 1x"></main>` );
	const stubs = MediaStubStore.load( outputDir );
	for ( const url of [ failedUrl, failedLarge ] ) stubs.markFailure( url, 'HTTP 503' );
	stubs.markFailure( absentUrl, 'Error: HTTP 404' );
	stubs.markFailure( goneUrl, 'HTTP 410' );
	stubs.markSuccess( 'https://cdn.example/lost.png', join( outputDir, 'media/lost.png' ) );
	capture.media( localUrl, 'media/logo.png', 'logo', stubs );
	stubs.flush();
	const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } ), 'utf8' ) );
	const $ = cheerio.load( readFileSync( join( outputDir, 'website/index.html' ), 'utf8' ) );
	expect( $( '#failed' ).attr( 'src' ) ).toBe( failedUrl );
	expect( $( '#failed' ).attr( 'srcset' ) ).toBe( `${ failedUrl } 1x,\n${ failedLarge } 2x` );
	// Only a failed download keeps its URL: a file missing from disk is still blanked.
	expect( $( '#missing' ).attr( 'src' ) ).toMatch( /^data:image\/gif;base64,/ );
	// The source has no such image, so the copy must not ask it for one.
	expect( $( '#absent' ).attr( 'src' ) ).toMatch( /^data:image\/gif;base64,/ );
	expect( $( '#gone' ).attr( 'src' ) ).toMatch( /^data:image\/gif;base64,/ );
	expect( $.html() ).not.toContain( 'brand.svg' );
	expect( $.html() ).not.toContain( 'retired.png' );
	expect( $( '#local' ).attr( 'src' ) ).toBe( '/media/logo.png' );
	expect( $( '#local' ).attr( 'srcset' ) ).toBe( '/media/logo.png 1x' );
	expect( receipt.portableMedia ).toMatchObject( { selected_count: 1, retained_external_count: 2, blanked_count: 3 } );
	const { unresolvedMedia } = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
	for ( const url of [ failedUrl, failedLarge ] ) expect( unresolvedMedia ).toContainEqual( { url, error: 'HTTP 503' } );
	expect( unresolvedMedia ).toContainEqual( { url: absentUrl, error: 'Error: HTTP 404' } );
	expect( unresolvedMedia ).toContainEqual( { url: goneUrl, error: 'HTTP 410' } );
} );

// A source page with a dead image shows its alt text, one line high. A copy that
// kept the declared size there would push everything below it down the page.
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'gives an image that is dead on the source the room it takes there', async ( { serve, newPage } ) => {
	const { server } = await serve( ( _, response ) => { response.writeHead( 404 ).end(); } );
	const deadUrl = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/cake.jpg`;
	const page = ( src: string ) => `<!doctype html><html><head><title>Cake</title></head><body><main><h1>Cake</h1><img id="dead" alt="A plate of cake" width="770" height="513" style="height:auto;max-width:100%" src="${ src }"></main></body></html>`;
	const capture = exportFixture();
	const outputDir = capture.build();
	capture.page( '/', page( deadUrl ) );
	const stubs = MediaStubStore.load( outputDir );
	stubs.markFailure( deadUrl, 'HTTP 404' );
	stubs.flush();
	exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
	const browserPage = await newPage( { viewport: { width: 390, height: 800 } } );
	const height = async ( html: string ) => {
		await browserPage.setContent( html, { waitUntil: 'load' } );
		return browserPage.locator( '#dead' ).evaluate( image => image.getBoundingClientRect().height );
	};
	const source = await height( page( deadUrl ) );
	expect( source ).toBeLessThan( 40 );
	expect( await height( readFileSync( join( outputDir, 'website/index.html' ), 'utf8' ) ) ).toBe( source );
} );
