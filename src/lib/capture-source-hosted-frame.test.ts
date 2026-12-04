import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';

// One public capture of two routes (~30 seconds): a page whose body is one large
// same-origin iframe, and a page with normal content plus a large third-party
// iframe (a second server addressed as `localhost`, another registrable domain).
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'reports a page whose main content is a retained source-hosted frame', async ( { serve } ) => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const root = mkdtempSync( join( parent, 'source-hosted-frame-' ) );
	const { server: thirdParty } = await serve( ( _request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( '<!doctype html><html><body><p>Video player</p></body></html>' );
	} );
	const embed = `http://localhost:${ ( thirdParty.address() as { port: number } ).port }/embed/video`;
	const frameStyle = 'display:block;border:0;width:100%;height:2000px';
	const pages: Record< string, string > = {
		'/': `<h1>Home</h1><p>Ordinary page content written by the owner.</p><a href="/framed">Framed</a><iframe title="Video" src="${ embed }" style="${ frameStyle }"></iframe>`,
		'/framed': `<iframe title="Code content" src="/content/index.html" style="${ frameStyle }"></iframe>`,
		'/content/index.html': '<h1>The whole site</h1><p>Lives inside the frame.</p>',
	};
	const { server } = await serve( ( request, response ) => {
		const body = pages[ request.url ?? '' ];
		if ( body === undefined ) { response.statusCode = 404; response.end( 'Not found' ); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html><html><head><style>body{margin:0}</style></head><body>${ body }</body></html>` );
	} );
	const url = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/`;
	try {
		const result = await captureWebsite( { url, outputDir: root, trustedOrigins: [ url ], captureImages: false, learnFluid: false, deferReference: true, templateClusters: false }, {
			findAdapter: () => ( {
				id: 'frame-fixture', detect: () => true,
				discover: async () => ( { urls: [ { url }, { url: url + 'framed' } ] } ),
			} ),
		} );
		expect( result.summary ).toMatchObject( { routesCaptured: 2, routesFailed: 0 } );
		expect( readFileSync( join( root, 'html/framed.html' ), 'utf8' ) ).toContain( '<iframe title="Code content"' );
		const written = JSON.parse( readFileSync( join( root, 'website/source-findings.json' ), 'utf8' ) );
		expect( written.schema ).toBe( 'static-site-importer/source-findings/v1' );
		const frames = written.findings.filter( ( finding: { code: string } ) => finding.code === 'source_hosted_content_frame' );
		// The reflow-only fixture saves one (desktop) document: exactly one row,
		// and none for the page whose large frame is a third-party embed.
		expect( frames ).toHaveLength( 1 );
		expect( frames[ 0 ] ).toMatchObject( {
			severity: 'warning', unit: 'page', loss_class: 'omitted_unit', owning_layer: 'data-liberation-agent',
			location: { url: url + 'framed', profile: 'desktop' }, message: expect.stringContaining( '127.0.0.1' ),
		} );
		expect( frames[ 0 ].message ).toMatch( /100% of the page's visible area/ );
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 180_000 );
