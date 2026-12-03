import type { Browser } from 'playwright';

const browsers = new Set<Browser>();

/** Include independently owned browsers (e.g. template light renders) in diagnostics. */
export function trackCaptureBrowser( browser: Browser ): void {
	if ( process.env.DLA_CAPTURE_MEMORY !== '1' ) return;
	browsers.add( browser );
	browser.once( 'disconnected', () => { browsers.delete( browser ); } );
}

/** Opt-in capture diagnostics; bytes are reported without rounding. */
export function logCaptureMemory( milestone: string, url?: string ): void {
	if ( process.env.DLA_CAPTURE_MEMORY !== '1' ) return;
	const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
	const contexts = [ ...browsers ].flatMap( browser => browser.contexts() );
	process.stderr.write( `[capture-memory] ${ JSON.stringify( {
		milestone, url, rss, heapUsed, external, arrayBuffers,
		contexts: contexts.length, pages: contexts.reduce( ( count, context ) => count + context.pages().length, 0 ),
	} ) }\n` );
}
