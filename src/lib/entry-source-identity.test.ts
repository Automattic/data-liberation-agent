import { afterAll, beforeAll, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { BROWSER_USER_AGENT, SOURCE_USER_AGENT } from './browser-kit/source-identity.js';
import { fetchEntryDocument } from './capture/entry-source.js';
import { runWithTrustedOrigins, safeFetch } from './media-fetch/safe-fetch.js';
import { SourceRequestGovernors } from './source-request-governor.js';

// An edge that hangs up on the declared crawler identity before any response
// and serves browsers (#2550).
const userAgents: Array< string | undefined > = [];
const server = createServer( ( req, res ) => {
	userAgents.push( req.headers[ 'user-agent' ] );
	if ( req.headers[ 'user-agent' ] === SOURCE_USER_AGENT ) return void req.socket.destroy();
	res.setHeader( 'content-type', 'text/html' );
	res.end( '<title>served</title>' );
} );
let origin: string;

beforeAll( async () => {
	await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
} );
afterAll( () => new Promise( resolve => server.close( resolve ) ) );

// ~50 ms: the refused request, then every request to that origin as the browser.
it( 'switches an origin that refuses the declared identity to the browser identity', async () => {
	const governors = new SourceRequestGovernors();
	const fetchEntry = () => runWithTrustedOrigins( [ origin ], () => fetchEntryDocument( `${ origin }/`, governors, { session: false } ) );
	expect( ( await fetchEntry() ).body.toString() ).toBe( '<title>served</title>' );
	await fetchEntry();
	// A caller that owns admission (template grouping) gets the origin's identity too.
	await runWithTrustedOrigins( [ origin ], () => governors.forOrigin( origin ).run( () => safeFetch( `${ origin }/`, { governors: null } ) ) );
	expect( userAgents ).toEqual( [ SOURCE_USER_AGENT, BROWSER_USER_AGENT, BROWSER_USER_AGENT, BROWSER_USER_AGENT ] );
} );
