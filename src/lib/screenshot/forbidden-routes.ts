/**
 * Forbidden phase: tell a route the source forbids from a client it blocks.
 *
 * One 401/403 cannot say which it is, so the decision waits until the pool is
 * done. The refusal is the source's own limit, recorded absent like a 404, when
 * another non-entry route on the origin was captured, the origin never
 * throttled or reset this client, and the entry still answers it afterwards
 * (one request, made only when a refusal needs it; it catches a client banned
 * midway through the run without a throttle response). Otherwise every refused
 * route stays a failure. The entry itself is never forgiven.
 */
import type { BrowserContext } from 'playwright';
import { orElse } from '../failure-class.js';
import { sendLog } from './capture-log.js';
import type { CaptureRun } from './capture-run.js';
import { createLinkProbeContext, inspectLink } from './link-expansion.js';

export async function settleForbiddenRoutes( run: CaptureRun ): Promise< void > {
	const { urls, entrypoint } = run.inventory;
	const { failedRoutes, forbiddenRoutes } = run.tally;
	const { manifest } = run.artifacts;
	if ( ! forbiddenRoutes.size || ! entrypoint || failedRoutes.has( entrypoint ) || run.lifecycle.deadlines.stalled ) return;
	const { origin } = new URL( entrypoint );
	const siblingCaptured = urls.some( url => {
		const entry = manifest.getEntry( url );
		return url !== entrypoint && new URL( url ).origin === origin && ! failedRoutes.has( url ) && Boolean( entry?.html ) && ! entry?.redirectedTo;
	} );
	if ( ! siblingCaptured || underPressure( run, origin ) || ! await entryStillServed( run, entrypoint ) || underPressure( run, origin ) ) return;
	for ( const [ url, status ] of forbiddenRoutes ) {
		if ( new URL( url ).origin !== origin ) continue;
		await manifest.updateEntry( url, { ...manifest.getEntry( url )!, sourceAbsentStatus: status } );
		failedRoutes.delete( url );
		run.tally.skipped++;
		sendLog( run.config.run.server, `[skip] ${ url } (HTTP ${ status }; the source serves this client its other routes)` );
	}
}

function underPressure( run: CaptureRun, origin: string ): boolean {
	const governor = run.config.source.governors?.forOrigin( origin );
	return Boolean( governor && ( governor.blockedClient || governor.throttleEvents > 0 ) );
}

async function entryStillServed( run: CaptureRun, entrypoint: string ): Promise< boolean > {
	let context: BrowserContext | undefined;
	try {
		context = await createLinkProbeContext( run );
		const { status, boundary } = await inspectLink( run, context, entrypoint );
		return ! boundary && status >= 200 && status < 300;
	} catch {
		// Unproven: the refused routes keep their failures.
		return false;
	} finally {
		await context?.close().catch( orElse( undefined ) );
	}
}
