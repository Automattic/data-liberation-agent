import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { defaultAdapter } from '../../adapters/default/index.js';
import { provenNonDocument } from '../capture/route-plan.js';
import { runWithTrustedOrigins } from '../media-fetch/safe-fetch.js';
import { LinkedFrontier } from '../screenshot/linked-frontier.js';
import { buildTemplateGroups, extendTemplateGroups } from './fingerprint.js';

it( 'remembers a proven download across linked-route batches without excluding ambiguous responses', async ( { serve } ) => {
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/get?id=1' ) response.writeHead( 200, { 'Content-Type': 'application/pdf' } ).end( '%PDF-1.4' );
		else if ( request.url === '/get?id=2' ) response.end( '<main>Untyped document</main>' );
		else response.writeHead( 200, { 'Content-Type': 'text/html' } ).end( '<html><body><main>Guide</main></body></html>' );
	} );
	await runWithTrustedOrigins( [ origin ], async () => {
		const sourceUrl = origin + '/';
		const file = origin + '/get?id=1';
		const untyped = origin + '/get?id=2';
		const report = await buildTemplateGroups( { sourceUrl, urls: [ sourceUrl ] } );
		await extendTemplateGroups( report, { sourceUrl, urls: [ file, untyped ] }, true );
		await extendTemplateGroups( report, { sourceUrl, urls: [ origin + '/next' ] }, true );
		const frontier = new LinkedFrontier( { nonDocument: provenNonDocument( report, { sourceUrl, adapter: defaultAdapter } ) } );
		expect( [ file, untyped ].filter( url => frontier.admit( url, 1 ) ) ).toEqual( [ untyped ] );
		expect( frontier.coverage().diagnostics ).toEqual( [ expect.objectContaining( { code: 'non_document_url', url: file } ) ] );
	} );
} );
