import { wixDocumentSelection } from '../../src/adapters/wix/document-selection.js';
import { assembleDeviceDocuments, installDeviceSelection } from '../../src/lib/document-selection.js';

function page( viewportId: string, viewport: string, bodyClass: string, width: number ): string {
	return `<!doctype html><html lang="en"><head>
		<meta id="${ viewportId }" name="viewport" content="${ viewport }">
		<style>main { max-width: ${ width }px; }</style>
	</head><body class="${ bodyClass }"><main>Example page</main></body></html>`;
}

const devicePages = {
	'Wix classic': {
		desktop: page( 'wixDesktopViewport', 'width=device-width', '', 960 ),
		mobile: page( 'wixMobileViewport', 'width=320', 'device-mobile-optimized', 320 ),
		tablet: page( 'wixTabletViewport', 'width=768', 'device-mobile-non-optimized', 768 ),
	},
	'Wix Studio': {
		desktop: page( 'wixDesktopViewport', 'width=device-width', 'responsive', 960 ),
		mobile: page( 'wixDesktopViewport', 'width=device-width', 'responsive device-mobile-responsive', 320 ),
	},
};

const generatedPages = Object.entries( devicePages ).map( ( [ name, documents ] ) => {
	const selection = wixDocumentSelection( documents );
	if ( ! selection ) throw new Error( `${ name } fixture did not produce a device selection` );
	const assembly = assembleDeviceDocuments( documents, selection );
	return { name, html: installDeviceSelection( assembly.html, assembly ) };
} );

process.stdout.write( JSON.stringify( generatedPages ) );
