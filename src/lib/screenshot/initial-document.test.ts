import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { LEARNED_GEOMETRY_ATTRIBUTE } from './fluid-baseline.js';
import { markInitialDocument, projectInitialDocument, releaseCopiedInitialMarks } from './initial-document.js';

const NODE = 'data-blocks-engine-capture-initial-node';
const transforms = ( html: string ) => [ ...html.matchAll( /<li class="slide( clone)?"[^>]*?style="transform: translateX\((-?\d+)px\)/g ) ].map( match => `${ match[1] ? 'c' : 'o' }${ match[2] }` );

describe( 'projectInitialDocument', () => {
	it( 'transfers no learned geometry through a correspondence mark that several later elements share', () => {
		const initial = `<html><head></head><body><ul><li class="slide" ${ NODE }="0" style="transform: translateX(0px)">A</li><li class="slide clone" ${ NODE }="1" style="transform: translateX(300px)">A</li></ul></body></html>`;
		// The runtime rebuilt its clone from the original with cloneNode(), which copied the mark.
		const later = `<html><head></head><body><ul><li class="slide" ${ NODE }="0" ${ LEARNED_GEOMETRY_ATTRIBUTE }="transform" style="transform: translateX(0px)">A</li><li class="slide clone" ${ NODE }="0" ${ LEARNED_GEOMETRY_ATTRIBUTE }="transform" style="transform: translateX(300px)">A</li></ul></body></html>`;
		expect( transforms( projectInitialDocument( initial, later ) ) ).toEqual( [ 'o0', 'c300' ] );
	} );

	it( 'keeps each original element\'s geometry when a runtime re-clones it after marking', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1200, height: 600 } } );
		// An infinite track appends clones of its slides and rebuilds them on every resize.
		await page.setContent( `<ul class="track">
			<li class="slide" style="transform: translateX(0px)">A</li>
			<li class="slide" style="transform: translateX(100px)">B</li>
			<li class="slide" style="transform: translateX(200px)">C</li>
		</ul>
		<script>
			const track = document.querySelector( '.track' );
			const originals = [ ...track.children ];
			const reclone = () => {
				track.querySelectorAll( '.clone' ).forEach( clone => clone.remove() );
				originals.forEach( ( slide, index ) => {
					const clone = slide.cloneNode( true );
					clone.classList.add( 'clone' );
					clone.style.transform = 'translateX(' + ( 300 + index * 100 ) + 'px)';
					track.append( clone );
				} );
			};
			reclone();
			addEventListener( 'resize', reclone );
		</script>` );
		await markInitialDocument( page );
		const initial = await page.content();
		await page.setViewportSize( { width: 1199, height: 600 } );
		await page.waitForFunction( () => document.querySelectorAll( '.clone' ).length === 3 );
		// The sweep records which properties it learned on every slide it fitted.
		await page.evaluate( name => document.querySelectorAll( '.slide' ).forEach( slide => slide.setAttribute( name, 'transform' ) ), LEARNED_GEOMETRY_ATTRIBUTE );
		await releaseCopiedInitialMarks( page );
		const learned = await page.content();
		expect( transforms( projectInitialDocument( initial, learned ) ) ).toEqual( [ 'o0', 'o100', 'o200', 'c300', 'c400', 'c500' ] );
	} );
} );
