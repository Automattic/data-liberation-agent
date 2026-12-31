import { expect, it } from 'vitest';
import { SourceRequestGovernors } from './source-request-governor.js';

const ok = async () => ( { status: 200, headers: new Headers() } );

it( 'attributes page documents by route and purpose, separating retries, reuse and subresources', async () => {
	const governors = new SourceRequestGovernors();
	const governor = governors.forOrigin( 'https://source.test' );
	const route = 'https://source.test/about';
	const load = ( purpose: string ) => ( { attribution: { url: route, document: { purpose, route } } } );
	await governor.run( ok, load( 'capture-desktop' ) );
	await governor.run( ok, load( 'capture-mobile' ) );
	await governor.run( ok, load( 'retry' ) );
	// A Node request names its stage; a browser subresource is not a document.
	await governor.run( ok, { attribution: { url: `${ route }#team`, phase: 'template-groups' } } );
	await governor.run( ok, { category: 'subresource', attribution: { url: `${ route }.css`, phase: 'navigate', document: false } } );
	// Another origin's governor shares the capture's one ledger.
	await governors.forOrigin( 'https://www.source.test' ).run( ok, { attribution: { url: 'https://www.source.test/', phase: 'discovery' } } );
	governors.documentLoads.record( 'reused', 'reference-1440', route );

	const loads = { 'capture-desktop': 1, 'capture-mobile': 1, retry: 1, 'template-groups': 1 };
	expect( governors.documentLoads.route( route ) ).toEqual( { loads, reused: { 'reference-1440': 1 } } );
	expect( governors.documentLoads.summary( [ route, 'https://source.test/never-loaded' ] ) ).toEqual( {
		loads: 5, reused: 1, byPurpose: { ...loads, discovery: 1 },
		routes: { [ route ]: { loads, reused: { 'reference-1440': 1 } }, 'https://source.test/never-loaded': { loads: {}, reused: {} } },
	} );
} );
