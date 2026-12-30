import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { it as browserIt } from '../../../test/browser.js';
import { assembleResponsiveCapture } from '../../lib/responsive-assembly.js';
import { captureScreenshots } from '../../lib/screenshot/screenshotter.js';
import { capture } from './capture.js';

const marker = '[data-blocks-engine-capture-comment-form="true"]';
const desktopBox = '<div id="wide-box" data-hook="comment-box"><div data-hook="comment-box"><button id="open-editor" data-hook="comment-box-placeholder">Join the discussion</button></div></div>';
const phoneBox = '<div id="narrow-box" data-hook="comment-box-placeholder"><input type="text" aria-label="Your response"></div>';
const widget = ( box: string ) => `<section data-hook="wc-root widget-id"><h2>Discussion</h2><hr>${ box }<ol data-hook="top-level-comment-list"><li>A reader’s note<div data-hook="comment-box"><button data-hook="comment-box-placeholder">Reply</button></div></li></ol></section>`;
const post = ( html: string ) => `<article data-hook="post-page"><h1>Garden journal</h1>${ html }</article>`;
const document = ( html: string, phone = false ) => `<!doctype html><html><head><title>Fixture</title><style>body:not(.phone) main{width:980px}</style></head><body${ phone ? ' class="phone"' : '' }><main>${ html }</main></body></html>`;
const annotate = ( html: string ) => capture.canonicalizeHtml!( html );

it( 'marks the outermost open composer in each document and preserves both in the responsive copy', () => {
	const desktop = annotate( document( post( widget( desktopBox ) ) ) );
	const phone = annotate( document( post( widget( phoneBox ) ), true ) );
	for ( const [ html, box ] of [ [ desktop, 'wide-box' ], [ phone, 'narrow-box' ] ] as const ) {
		const $ = load( html );
		expect( $( marker ).map( ( _, node ) => node.attribs.id ).get() ).toEqual( [ box ] );
		expect( $( `h2 + hr + #${ box } + ol` ) ).toHaveLength( 1 );
		expect( annotate( html ) ).toBe( html );
	}
	const { html } = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: phone, portableDesktopHtml: desktop, portableMobileHtml: phone, switchWidth: 767 } );
	const $ = load( html );
	expect( $( marker ).map( ( _, node ) => node.attribs.id ).get().sort() ).toEqual( [ 'narrow-box', 'wide-box' ] );
} );

it( 'leaves closed, unmounted and unrelated boxes unmarked alongside an eligible post composer', () => {
	const closed = post( widget( '<div data-hook="comment-box"><button data-hook="comment-box-placeholder" disabled>Unavailable</button></div>' ) );
	const unmounted = post( '<div data-hook="comments-section-placeholder"></div><textarea>Notes</textarea>' );
	const unrelated = widget( desktopBox );
	for ( const html of [ closed, unmounted, unrelated, post( `<aside>${ phoneBox }</aside>` ), post( widget( `<div hidden>${ phoneBox }</div>` ) ) ] ) {
		expect( annotate( document( html ) ) ).toBe( document( html ) );
	}
	expect( load( annotate( document( `${ closed }${ unmounted }${ unrelated }${ post( widget( phoneBox ) ) }` ) ) )( marker ).map( ( _, node ) => node.attribs.id ).get() ).toEqual( [ 'narrow-box' ] );
} );

describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'Wix comment composer capture', () => {
	browserIt( 'does not open the editor during scripted-button probes of an extra device document', async ( { serve } ) => {
		const { origin } = await serve( ( _request, response ) => {
			response.setHeader( 'Content-Type', 'text/html' );
			response.end( document( post( widget( desktopBox ) ) + `<script>
				document.getElementById('open-editor').addEventListener('click', () => {
					const editor = document.createElement('textarea');
					editor.id = 'live-editor';
					document.getElementById('wide-box').append(editor);
				});
			</script>` ) );
		} );
		mkdirSync( '.tmp-test', { recursive: true } );
		const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/wix-comment-form-' ) );
		try {
			const url = `${ origin }/post/garden-journal`;
			const result = await captureScreenshots( {
				urls: [ url ], outputDir, settleMs: 0, learnFluid: false, captureImages: false,
				viewports: [ { id: 'tablet', width: 820, height: 900 } ],
				probeExclusions: capture.probeExclusions, canonicalizeHtml: capture.canonicalizeHtml,
			} );
			expect( result.failed ).toBe( 0 );
			const { entries } = JSON.parse( readFileSync( result.manifestPath, 'utf8' ) );
			const entry = entries[ url ];
			expect( entry.scriptedLinks.tablet.reasons ).toEqual( { owned: entry.scriptedLinks.tablet.candidates } );
			const $ = load( readFileSync( join( outputDir, entry.profiles.tablet.html ), 'utf8' ) );
			expect( $( `#wide-box${ marker }` ) ).toHaveLength( 1 );
			expect( $( '#live-editor' ) ).toHaveLength( 0 );
		} finally {
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 30_000 );
} );
