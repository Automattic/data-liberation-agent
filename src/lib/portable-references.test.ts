import { describe, expect, it } from 'vitest';
import * as cheerio from 'cheerio';
import { collectAssets } from './image-assets.js';
import { dependencyReferences, prepareMetadataImageLocalizer, preparePortableReplacements, removeDanglingMediaSources } from './portable-references.js';
import { TRANSPARENT_IMAGE_DATA_URL } from './portable-assets.js';

describe( 'prepareMetadataImageLocalizer', () => {
	it( 'preserves ordinary image serialization and rewrite boundaries without metadata', () => {
		const localize = prepareMetadataImageLocalizer( new Map() );
		const html = `<!doctype html><p>Before<IMG SRC='/image?a=1&amp;b=2' alt='A "quote"'>After</p>`;
		expect( localize( html, 'https://example.test/', part => part.replace( '/image', '/portable' ) ) ).toBe(
			'<!doctype html><p>Before<img src="/portable?a=1&amp;b=2" alt="A &quot;quote&quot;">After</p>'
		);
	} );
	it( 'keeps scheme equivalence scoped to the page host and resolves relative sources per route', () => {
		const localize = prepareMetadataImageLocalizer( new Map( [
			[ 'http://example.test/a/photo.png', 'website/http.png' ],
			[ 'photo.png', 'website/relative.png' ],
		] ) );
		const html = '<meta property="og:image" content="http://example.test/a/photo.png">';
		const image = ( page: string ) => cheerio.load( localize( html, page, value => value ) )( 'meta' ).attr( 'content' );
		expect( image( 'https://example.test/a/page' ) ).toBe( '/relative.png' );
		expect( image( 'https://example.test/b/page' ) ).toBe( '/http.png' );
		expect( image( 'http://example.test/a/page' ) ).toBe( '/relative.png' );
		expect( image( 'https://other.test/a/page' ) ).toBe( '/http.png' );
	} );
	it( 'localizes Squarespace lazy galleries and product variants without bypassing ordinary image rewrites', () => {
		const documentUrl = 'https://shop.example.test/products/sticker';
		const gallery = 'https://images.squarespace-cdn.com/content/gallery.jpg';
		const normal = 'https://images.squarespace-cdn.com/content/normal.jpg';
		const large = 'https://images.squarespace-cdn.com/content/normal-large.jpg';
		const variant = 'https://images.squarespace-cdn.com/content/variant.jpg';
		const paths = new Map( [
			[ gallery, 'website/media/gallery.webp' ],
			[ normal, 'website/media/normal.webp' ],
			[ large, 'website/media/normal-large.webp' ],
			[ variant, 'website/media/variant.webp' ],
		] );
		const rewrite = preparePortableReplacements( new Map(
			[ ...paths ].map( ( [ source, path ] ) => [ source, `/${ path.slice( 'website/'.length ) }` ] )
		) );
		const html = `<html><body>
			<img class="product-gallery-slides-item-image" src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=" data-src="${ gallery }" data-image="${ gallery }">
			<img id="normal" src="${ normal }" srcset="${ normal } 400w, ${ large } 800w">
			<script type="application/ld+json">${ JSON.stringify( {
				'@context': 'https://schema.org', '@type': 'ProductGroup',
				hasVariant: [ { '@type': 'Product', image: variant } ],
			} ) }</script>
		</body></html>`;
		const $ = cheerio.load( prepareMetadataImageLocalizer( paths )(
			html, documentUrl, content => rewrite( content, documentUrl )
		) );
		const lazy = $( '.product-gallery-slides-item-image' );
		for ( const attribute of [ 'data-src', 'data-image', 'src' ] ) {
			expect( lazy.attr( attribute ) ).toBe( '/media/gallery.webp' );
		}
		expect( $( '#normal' ).attr( 'src' ) ).toBe( '/media/normal.webp' );
		expect( $( '#normal' ).attr( 'srcset' ) ).toBe( '/media/normal.webp 400w, /media/normal-large.webp 800w' );
		expect( JSON.parse( $( 'script' ).text() ).hasVariant[ 0 ].image ).toBe( '/media/variant.webp' );
	} );
} );

describe( 'dependencyReferences', () => {
	it( 'resolves and localizes an unquoted CSS-escaped stylesheet URL', () => {
		const css = String.raw`.hero{background:url(https\:\/\/example.test\/a.png)}`;
		const url = 'https://example.test/a.png';
		const stylesheet = 'https://example.test/theme/style.css';
		expect( collectAssets( [ { url: stylesheet, html: `<style>${ css }</style>` } ] ).map( asset => asset.source_urls ) ).toEqual( [ [ url ] ] );
		expect( dependencyReferences( css, stylesheet, true ) ).toEqual( [ { reference: url, url, kind: 'css' } ] );
		const rewrite = preparePortableReplacements( new Map( [ [ url, '/media/a.png' ] ] ) );
		expect( rewrite( css ) ).toBe( '.hero{background:url(/media/a.png)}' );
	} );

	it( 'extracts whole quoted CSS URLs and unescaped identities from serialized capture styles', () => {
		const url = 'https://cdn.test/banner.png?format=300w)';
		const css = `a{background:url("${ url }")} b{background:url(\\"${ url }\\")}`;
		expect( dependencyReferences( css, 'https://example.test/', true ) ).toEqual( [
			{ reference: url, url, kind: 'css' },
		] );
	} );
} );

describe( 'preparePortableReplacements', () => {
	it( 'resolves URL attributes to captured identities while preserving fragments', () => {
		const rewrite = preparePortableReplacements( new Map( [
			[ 'https://example.test/icons/sprite.svg?v=1&theme=dark', '/assets/sprite.svg' ],
		] ) );
		const html = '<img src="//example.test/icons/sprite.svg?v=1&amp;theme=dark"><svg><use href="../icons/sprite.svg?v=1&amp;theme=dark#a"/><use xlink:href="https://example.test/icons/sprite.svg?v=1&amp;theme=dark#b"/><use href="#inline"/><use href="https://other.test/icons/sprite.svg?v=1&amp;theme=dark#a"/><use href="../icons/sprite.svg?v=2#a"/></svg>';
		expect( rewrite( html, 'https://example.test/news/' ) ).toBe(
			'<img src="/assets/sprite.svg"><svg><use href="/assets/sprite.svg#a"/><use xlink:href="/assets/sprite.svg#b"/><use href="#inline"/><use href="https://other.test/icons/sprite.svg?v=1&amp;theme=dark#a"/><use href="../icons/sprite.svg?v=2#a"/></svg>'
		);
	} );
} );

describe( 'removeDanglingMediaSources', () => {
	it( 'never blanks a page link, canonical, or og:url that shares a dangling video source URL', () => {
		// A serialized `<video src="">` resolves to its own document URL. When that
		// "media" fails, the image placeholder belongs to image references only:
		// metadata and images split the document into spans, and no span other
		// than the video's own may treat the page URL as a lost image.
		const page = 'https://example.test/video-gallery.html';
		const lost = 'https://example.test/lost.png';
		const html = `<html><head><link rel="canonical" href="${ page }"><meta property="og:url" content="${ page }"></head>` +
			`<body><nav><a href="${ page }" class="active">Videos</a></nav><img id="lost" src="${ lost }">` +
			`<a id="mobile" href="${ page }">Videos</a><video src="${ page }" controls></video></body></html>`;
		const result = removeDanglingMediaSources( html, [
			{ reference: lost, url: lost, mediaReplacements: new Map() },
			{ reference: page, url: page, mediaReplacements: new Map() },
		] );
		const $ = cheerio.load( result );
		expect( $( 'link[rel=canonical]' ).attr( 'href' ) ).toBe( page );
		expect( $( 'meta[property="og:url"]' ).attr( 'content' ) ).toBe( page );
		expect( $( 'nav a' ).attr( 'href' ) ).toBe( page );
		expect( $( '#mobile' ).attr( 'href' ) ).toBe( page );
		expect( $( 'video' ).attr( 'src' ) ).toBe( page );
		expect( $( '#lost' ).attr( 'src' ) ).toBe( TRANSPARENT_IMAGE_DATA_URL );
	} );
} );
