import { describe, expect, it } from 'vitest';
import { ImageViews } from './image-views.js';

const ORIGIN = 'https://example.com';
const url = ( path: string ) => `${ ORIGIN }${ path }`;

/** The site's shell around `main`: header with a logo and menu, sidebar, footer. */
const page = ( main: string, { title = 'Album', head = '', menu = '' } = {} ): string =>
	`<!doctype html><html><head><title>${ title }</title>${ head }<script src="/site.js"></script></head><body>` +
	`<header><a href="/"><img src="/logo.png"></a><nav><a href="/">Home</a><a href="/album.html">Album</a>${ menu }</nav></header>` +
	`<main>${ main }</main><aside><h4>Latest</h4><p>Hello there <img src="/smile.png"></p><a href="#">Share</a></aside>` +
	'<footer><input type="hidden" name="token" value="1">Studio</footer></body></html>';

const thumbnail = ( name: string ) => `<li><a href="/${ name }.html"><img src="/thumbs/${ name }.jpg"></a></li>`;
const photo = '<div class="photo"><img src="/photos/a.jpg"></div>';
const album = page( `<h1>Album</h1><p>Shared words</p><ul>${ thumbnail( 'a' ) }${ thumbnail( 'b' ) }</ul>` );

/** The image `/a.html` is proven to be the view of, given its document and the other pages read. */
function viewOf( document: string, pages: Record< string, string > = { '/album.html': album } ): string | undefined {
	const views = new ImageViews( [ url( '/' ) ] );
	for ( const [ path, html ] of Object.entries( { ...pages, '/a.html': document } ) ) views.observe( url( path ), html );
	views.prove( [ '/a.html', ...Object.keys( pages ) ].map( url ) );
	return views.get( url( '/a.html' ) )?.imageUrl;
}

describe( 'image views', () => {
	it.each( [
		[ 'one image in the shared shell', page( photo ), '/photos/a.jpg' ],
		[ 'head metadata of its own', page( photo, { head: '<meta property="og:image" content="/photos/a.jpg"><link rel="canonical" href="/album?photo=1">' } ), '/photos/a.jpg' ],
		[ 'an image that links to its original', page( '<a href="/originals/a.jpg"><img src="/photos/a.jpg"></a>' ), '/originals/a.jpg' ],
		[ 'several renditions', page( '<img src="/photos/a.jpg" srcset="/photos/a-400.jpg 400w, /photos/a-1600.jpg 1600w">' ), '/photos/a-1600.jpg' ],
		[ 'the thumbnail file itself, scaled up', page( '<img src="/thumbs/a.jpg">' ), '/thumbs/a.jpg' ],
		[ 'text the linking page already shows', page( `${ photo }<p>Shared words</p>` ), '/photos/a.jpg' ],
		[ 'arrows to the other photos', page( `${ photo }<a href="/b.html"></a>` ), '/photos/a.jpg' ],
	] )( 'recognises a document with %s', ( _name, document, image ) => {
		expect( viewOf( document ) ).toBe( url( image ) );
	} );

	it.each( [
		[ 'a caption', `${ photo }<p>Sunset</p>` ],
		[ 'a heading', `<h2>Sunset</h2>${ photo }` ],
		[ 'alternative text', '<img src="/photos/a.jpg" alt="Sunset">' ],
		[ 'a title attribute', '<a title="Sunset"><img src="/photos/a.jpg"></a>' ],
		[ 'a form', `${ photo }<form action="/comment"></form>` ],
		[ 'a video', `${ photo }<video src="/a.mp4"></video>` ],
		[ 'a script of its own', `${ photo }<script>render( 1 )</script>` ],
		[ 'a background image', `${ photo }<div style="background:url(/photos/c.jpg)"></div>` ],
		[ 'a second image', `${ photo }<img src="/photos/c.jpg">` ],
		[ 'a link the linking page lacks', `${ photo }<a href="/shop.html"></a>` ],
		[ 'no image', '' ],
		[ 'only a beacon', '<img src="/count?page=a" width="1" height="1">' ],
	] )( 'keeps a document with %s as a page', ( _name, main ) => {
		expect( viewOf( page( main ) ) ).toBeUndefined();
	} );

	it( 'keeps a document with a title of its own as a page', () => {
		expect( viewOf( page( photo, { title: 'Sunset' } ) ) ).toBeUndefined();
	} );

	it( 'keeps a route the site names in a link or in its navigation', () => {
		const about = page( '<p>About</p><a href="/a.html">Our price list</a>' );
		expect( viewOf( page( photo ), { '/album.html': album, '/about.html': about } ) ).toBeUndefined();
		const menu = '<a href="/a.html"><img src="/thumbs/a.jpg"></a>';
		expect( viewOf( page( photo, { menu } ), { '/album.html': page( `<ul>${ thumbnail( 'a' ) }</ul>`, { menu } ) } ) ).toBeUndefined();
	} );

	it( 'keeps a route no image links to, and the entry page', () => {
		expect( viewOf( page( photo ), { '/album.html': page( '<h1>Album</h1>' ) } ) ).toBeUndefined();
		const views = new ImageViews( [ url( '/a.html' ) ] );
		views.observe( url( '/album.html' ), album );
		views.observe( url( '/a.html' ), page( photo ) );
		expect( views.prove( [ url( '/a.html' ) ] ) ).toEqual( [] );
	} );

	// A photo that links on to the next one is the only way to reach it.
	it( 'keeps a chain of photos each linked only from the one before', () => {
		const first = page( '<a href="/next.html"><img src="/photos/a.jpg"></a>' );
		expect( viewOf( first, { '/album.html': album, '/next.html': page( '<img src="/photos/n.jpg">' ) } ) ).toBeUndefined();
	} );

	it( 'lists images whose address names no image file', () => {
		const views = new ImageViews( [ url( '/' ) ] );
		views.observe( url( '/album.html' ), album );
		views.observe( url( '/a.html' ), page( photo ) );
		views.observe( url( '/b.html' ), page( '<img src="/image?id=2">' ) );
		expect( views.prove( [ url( '/a.html' ), url( '/b.html' ) ] ) ).toHaveLength( 2 );
		expect( views.unnamedImages() ).toEqual( [ url( '/image?id=2' ) ] );
	} );

	it( 'points links to a view at its image', () => {
		const views = new ImageViews( [ url( '/' ) ] );
		views.observe( url( '/album.html' ), album );
		views.observe( url( '/a.html' ), page( photo ) );
		expect( views.linkImages( album, url( '/album.html' ) ) ).toBe( album );
		expect( views.prove( [ url( '/a.html' ) ] ) ).toEqual( [ url( '/a.html' ) ] );
		const linked = views.linkImages( album, url( '/album.html' ) );
		expect( linked ).toContain( `<a href="${ url( '/photos/a.jpg' ) }"><img src="/thumbs/a.jpg"></a>` );
		expect( linked ).toContain( '<a href="/b.html"><img src="/thumbs/b.jpg"></a>' );
		expect( views.diagnostic( url( '/a.html' ) ) ).toMatchObject( { code: 'route_image_view', url: url( '/a.html' ) } );
		expect( views.diagnostic( url( '/b.html' ) ) ).toBeUndefined();
	} );
} );
