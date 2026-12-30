import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from './capture.js';

const PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
const INLINE = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E';
const picture = ( path: string ) => `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><title>${ path }</title><rect width="300" height="200" fill="teal"/></svg>`;

/** When each card's script sets the real picture. `inline` cards have no script. */
const CARDS = [ 'load', 'load-delayed', 'intersect', 'intersect-delayed', 'inline' ];
const ATTRIBUTES = [ { attribute: 'href', id: 'plain' }, { attribute: 'xlink:href', id: 'xlink' } ];

// One capture for the whole table, about 25 s.
it( 'exports the picture a script gives each SVG <image>, through href and xlink:href', async ( { serve } ) => {
	const cards = CARDS.flatMap( ( when, row ) => ATTRIBUTES.map( ( { attribute, id } ) => `
		<svg width="300" height="200" viewBox="0 0 300 200"><defs><mask id="m-${ id }-${ row }"><rect width="300" height="200" fill="white"/></mask></defs>
		<image id="${ id }-${ when }" data-when="${ when }" data-attribute="${ attribute }" ${ attribute }="${ when === 'inline' ? INLINE : PLACEHOLDER }" width="300" height="200" mask="url(#m-${ id }-${ row })"/></svg>` ).join( '' ) );
	const html = `<!doctype html><title>Cards</title><main>${ cards.map( ( card, row ) => `<section style="height:${ row ? 700 : 220 }px">${ card }</section>` ).join( '' ) }</main><script>
		const reveal = image => image.setAttribute( image.dataset.attribute, '/pictures/' + image.id + '.svg' );
		const observer = new IntersectionObserver( entries => entries.forEach( ( { isIntersecting, target } ) => {
			if ( ! isIntersecting ) return;
			observer.unobserve( target );
			if ( target.dataset.when === 'intersect' ) reveal( target ); else setTimeout( reveal, 2500, target );
		} ) );
		addEventListener( 'load', () => {
			document.querySelectorAll( '[data-when=load]' ).forEach( reveal );
			setTimeout( () => document.querySelectorAll( '[data-when=load-delayed]' ).forEach( reveal ), 3000 );
			document.querySelectorAll( '[data-when^=intersect]' ).forEach( image => observer.observe( image ) );
		} );
	</script>`;
	const { origin } = await serve( ( request, response ) => {
		const path = request.url!;
		if ( path === '/' ) response.writeHead( 200, { 'content-type': 'text/html' } ).end( html );
		else if ( /^\/pictures\/[\w-]+\.svg$/.test( path ) ) response.writeHead( 200, { 'content-type': 'image/svg+xml' } ).end( picture( path ) );
		else response.writeHead( 404 ).end();
	} );
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test', 'svg-image-' ) );
	try {
		const result = await captureWebsite( { url: `${ origin }/`, outputDir, trustedOrigins: [ origin ] }, {
			findAdapter: () => ( { id: 'fixture', discover: async () => ( { urls: [], siteMeta: { title: 'Cards' } } ) } ),
		} );
		expect( result.failures ).toEqual( [] );
		const exported = readFileSync( join( outputDir, 'website/index.html' ), 'utf8' );
		for ( const { attribute, id } of ATTRIBUTES ) for ( const when of CARDS ) {
			const card = `${ id }-${ when }`;
			// Read as written: an HTML parser reports xlink:href as href.
			const value = exported.match( new RegExp( `<image id="${ card }"[^>]* ${ attribute }="([^"]*)"` ) )?.[ 1 ];
			if ( when === 'inline' ) { expect( value, card ).toBe( INLINE ); continue; }
			expect( value, card ).toMatch( /^\/[^/]/ );
			const file = join( outputDir, 'website', value! );
			expect( existsSync( file ), `${ card }: ${ value }` ).toBe( true );
			expect( readFileSync( file, 'utf8' ), card ).toContain( `/pictures/${ card }.svg` );
		}
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 90_000 );
