import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wixAdapter } from '../../src/adapters/wix/index.js';
import { exportWebsiteCapture } from '../../src/lib/capture-export.js';

function page( viewportId: string, viewport: string, bodyClass: string, width: number ): string {
	return `<!doctype html><html lang="en" dir="ltr" class="example-root width&lt;${ width }" style="--page-width: ${ width }px"><head>
		<meta id="${ viewportId }" name="viewport" content="${ viewport }">
		<style>main { max-width: ${ width }px; }</style>
	</head><body dir="auto" class="${ bodyClass }" style="margin: 0"><main>Example page</main></body></html>`;
}

const classic = {
	desktop: page( 'wixDesktopViewport', 'width=device-width', 'example-desktop', 960 ),
	mobile: page( 'wixMobileViewport', 'width=320', 'device-mobile-optimized', 320 ),
};
const fixtures: Array<{ name: string; route: string; desktop: string; mobile: string; tablet?: string }> = [
	{ name: 'Wix classic', route: '', ...classic,
		tablet: page( 'wixTabletViewport', 'width=768', 'device-mobile-non-optimized', 768 ),
	},
	{ name: 'Wix classic without tablet', route: 'classic-without-tablet/', ...classic },
	{ name: 'Wix Studio', route: 'studio/',
		desktop: page( 'wixDesktopViewport', 'width=device-width', 'responsive', 960 ),
		mobile: page( 'wixDesktopViewport', 'width=device-width', 'responsive device-mobile-responsive', 320 ),
	},
];

const sourceUrl = 'https://example.test/';
const outputDir = mkdtempSync( join( tmpdir(), 'dla-device-pages-' ) );
try {
	const entries = Object.fromEntries( fixtures.map( ( { route, desktop, mobile, tablet }, index ) => {
		const html = `${ index }-desktop.html`;
		const mobileHtml = `${ index }-mobile.html`;
		writeFileSync( join( outputDir, html ), desktop );
		writeFileSync( join( outputDir, mobileHtml ), mobile );
		const entry = { html, mobileHtml };
		const url = new URL( route, sourceUrl ).href;
		if ( tablet === undefined ) return [ url, entry ];
		const tabletHtml = `${ index }-tablet.html`;
		writeFileSync( join( outputDir, tabletHtml ), tablet );
		return [ url, { ...entry, profiles: { tablet: { html: tabletHtml } } } ];
	} ) );
	mkdirSync( join( outputDir, 'screenshots' ) );
	writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );

	const { id, liberation } = wixAdapter;
	exportWebsiteCapture( {
		outputDir, sourceUrl, platform: id, summary: {}, failures: [],
		canonicalizeHtml: liberation?.canonicalizeHtml?.bind( liberation ),
		resolveDocumentSelection: liberation?.documentSelection,
	} );
	const pages = fixtures.map( ( { name, route } ) => ( {
		name, html: readFileSync( join( outputDir, 'website', route, 'index.html' ), 'utf8' ),
	} ) );
	process.stdout.write( JSON.stringify( pages ) );
} finally {
	rmSync( outputDir, { recursive: true, force: true } );
}
