import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import { exportFixture } from '../../test/export-fixture.js';
import { exportWebsiteCapture } from './capture-export.js';
import { BOX_TREE_SCHEMA } from './diagnostics/schemas.js';
import { measuresPaint } from './painted-box-evidence.js';

const box = { x: 0, y: 2571, width: 1440, height: 405 };
const observed = ( style: Record< string, string >, border_box = box ) => ( { border_box, used_styles: { display: 'block', visibility: 'visible', opacity: '1', 'background-color': 'rgba(0, 0, 0, 0)', 'background-image': 'none', 'border-top': '0px none rgb(0, 0, 0)', outline: '3px none rgb(0, 0, 0)', 'box-shadow': 'none', ...style } } );

describe( 'measuresPaint', () => {
	it.each( [
		[ 'a background colour', observed( { 'background-color': 'rgb(0, 158, 160)' } ), true ],
		[ 'a background image', observed( { 'background-image': 'url("band.png")' } ), true ],
		[ 'a border', observed( { 'border-top': '1px solid rgb(0, 0, 0)' } ), true ],
		[ 'a shadow', observed( { 'box-shadow': 'rgb(0, 0, 0) 0px 1px 2px 0px' } ), true ],
		[ 'no paint of its own', observed( {} ), false ],
		[ 'an outline width with no outline style', observed( { outline: '3px none rgb(0, 0, 0)' } ), false ],
		[ 'paint on an empty box', observed( { 'background-color': 'rgb(0, 158, 160)' }, { ...box, height: 0 } ), false ],
		[ 'paint on a hidden box', observed( { 'background-color': 'rgb(0, 158, 160)', visibility: 'hidden' } ), false ],
		[ 'paint on an undisplayed box', observed( { 'background-color': 'rgb(0, 158, 160)', display: 'none' } ), false ],
		[ 'paint at zero opacity', observed( { 'background-color': 'rgb(0, 158, 160)', opacity: '0' } ), false ],
	] )( '%s', ( _name, observation, painted ) => {
		expect( measuresPaint( observation ) ).toBe( painted );
	} );
} );

// #2505: a builder's chrome is an empty background layer under the header and
// the footer alike. Its name `bgLayers_SITE_FOOTER` read as footer
// scaffolding, so export pruned the footer's layer (and its colour band) while
// the header's identical layer survived. The capture measured it painting.
describe( 'a measured, painted background layer', () => {
	const layer = ( part: string, ids: [ string, string, string ] ) =>
		`<div class="wrap"><div id="bgLayers_${ part }" data-motion-part="BG_LAYER ${ part }" class="layers" data-blocks-engine-node-id="${ ids[ 0 ] }">` +
		`<div data-testid="colorUnderlay" class="underlay" data-blocks-engine-node-id="${ ids[ 1 ] }"></div>` +
		`<div id="bgMedia_${ part }" data-motion-part="BG_MEDIA ${ part }" class="media" data-blocks-engine-node-id="${ ids[ 2 ] }"></div></div></div>`;
	const page = '<!doctype html><html><head><title>News</title><style>#SITE_FOOTER{--bg-overlay-color:rgb(0, 158, 160)}.underlay{background-color:var(--bg-overlay-color)}</style></head><body>' +
		`<header id="SITE_HEADER">${ layer( 'SITE_HEADER', [ 'n1', 'n2', 'n3' ] ) }<a href="/">Home</a></header>` +
		'<main><h1>News</h1><p>Latest stories.</p></main>' +
		`<footer id="SITE_FOOTER">${ layer( 'SITE_FOOTER', [ 'n4', 'n5', 'n6' ] ) }<p>Join the reader list!</p></footer>` +
		'</body></html>';
	// As the box tree records it: the underlay paints teal, its wrappers do not.
	const boxTree = ( html: string, hash = createHash( 'sha256' ).update( html ).digest( 'hex' ) ) => ( {
		schema: BOX_TREE_SCHEMA, source_path: 'html/page-0.html', source_hash: hash,
		viewports: { desktop: { width: 1440, height: 900 } },
		nodes: {
			n4: { children: [ 'n5', 'n6' ], viewports: { desktop: observed( { position: 'absolute' } ) } },
			n5: { children: [], viewports: { desktop: observed( { position: 'absolute', 'background-color': 'rgb(0, 158, 160)' } ) } },
			n6: { children: [], viewports: { desktop: observed( {} ) } },
		},
	} );
	const exported = ( tree?: ( html: string ) => unknown ) => {
		const fixture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		fixture.page( '/', page );
		if ( tree ) fixture.json( 'box-tree/page-0.json', tree( page ) );
		const outputDir = fixture.build();
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'test', summary: {}, failures: [] } );
		return cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
	};

	it( 'keeps the footer layer the capture measured painting, as it keeps the header layer', () => {
		const $ = exported( boxTree );
		expect( $( '#SITE_HEADER #bgLayers_SITE_HEADER > .underlay + #bgMedia_SITE_HEADER' ) ).toHaveLength( 1 );
		expect( $( '#SITE_FOOTER > .wrap > #bgLayers_SITE_FOOTER > .underlay + #bgMedia_SITE_FOOTER' ) ).toHaveLength( 1 );
	} );

	it( 'leaves the name heuristic in charge without bound measurements', () => {
		expect( exported()( '#bgLayers_SITE_FOOTER' ) ).toHaveLength( 0 );
		// A sidecar measured on other bytes says nothing about these.
		expect( exported( html => boxTree( html, '0'.repeat( 64 ) ) )( '#bgLayers_SITE_FOOTER' ) ).toHaveLength( 0 );
		expect( exported( boxTree )( '#bgLayers_SITE_HEADER' ) ).toHaveLength( 1 );
	} );
} );
