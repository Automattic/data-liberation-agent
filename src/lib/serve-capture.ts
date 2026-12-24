import { resolveLiberatedRun } from './liberated-run.js';
import { startStaticServer, type StaticServer } from './static-server.js';

/** Serve the owned portable artifact with the same route resolution as fidelity checks.
 * The caller owns close(); no live-source request or browser is needed.
 */
export function serveCapture( directory: string ): Promise< StaticServer > {
	const { websiteDir } = resolveLiberatedRun( directory );
	return startStaticServer( websiteDir );
}
