/**
 * Test setup: `localtest.me` and `*.localtest.me` resolve to 127.0.0.1 inside
 * the test processes, so fixtures need no public DNS record (#725).
 *
 * Tests need a public-looking name because capture refuses loopback hosts. The
 * public record does point at loopback, but resolvers with DNS-rebinding
 * protection drop that answer. Three resolvers are involved:
 *   - Node (fetch, http, Playwright's request API) goes through `dns.lookup`.
 *   - Chromium resolves for itself, so every launch gets a resolver rule. The
 *     rule is added where the process is spawned, which covers launches made by
 *     tests and by production code without loading Playwright here.
 *   - Node child processes load this file again through NODE_OPTIONS.
 */
import childProcess from 'node:child_process';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';

const isFixtureHost = host => /^(?:.+\.)?localtest\.me$/i.test( host );
const RESOLVER_RULES = '--host-resolver-rules=MAP localtest.me 127.0.0.1, MAP *.localtest.me 127.0.0.1';

// Looking up the literal address keeps Node's own option and callback handling.
for ( const api of [ dns, dns.promises ] ) {
	const lookup = api.lookup;
	api.lookup = Object.defineProperties(
		( host, ...rest ) => lookup( isFixtureHost( host ) ? '127.0.0.1' : host, ...rest ),
		Object.getOwnPropertyDescriptors( lookup )
	);
}

const spawn = childProcess.spawn;
childProcess.spawn = ( command, args, ...rest ) => {
	const launchesChromium = Array.isArray( args ) && args.some( arg => String( arg ).startsWith( '--remote-debugging-' ) );
	return spawn( command, launchesChromium ? [ RESOLVER_RULES, ...args ] : args, ...rest );
};
syncBuiltinESMExports();

const hook = `--import=${ import.meta.url }`;
if ( ! process.env.NODE_OPTIONS?.includes( hook ) ) {
	process.env.NODE_OPTIONS = [ process.env.NODE_OPTIONS, hook ].filter( Boolean ).join( ' ' );
}
