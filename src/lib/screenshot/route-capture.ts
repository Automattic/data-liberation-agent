/**
 * Per-route capture, as an explicit phase list:
 *
 *   claim → alias → device → plan profiles → reuse
 *     → capture profiles (built-in, incomplete-document recovery, pending players, additional)
 *     → merge evidence → commit → record → report
 *
 * Each phase is a named function over the run (capture-run.ts) and the
 * route's own state (route-plan.ts). Profile passes live in profile-capture.ts.
 */
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SIGN_IN_GATE_FAILURE, SourceLoginRequiredError } from '../access-gate.js';
import { orElse } from '../failure-class.js';
import { routeProfileTimeoutDiagnostic } from '../capture-time-budget.js';
import { boundaryIdentity } from '../source-navigation.js';
import { documentRequestUrl } from '../url/route-key.js';
import { incompleteDeviceDocument } from '../responsive-assembly.js';
import { forbiddenDocumentStatus, isAbsentDocumentError, isSourceCaptureUrl } from './absent-document.js';
import { sendLog } from './capture-log.js';
import type { CaptureRun } from './capture-run.js';
import { storePanelBoxTrees } from './panel-box-trees.js';
import { mergeInteractionReports } from './interaction-report-merge.js';
import type { FailureEntry, ManifestEntry, ProfileDiagnostic } from './manifest-queue.js';
import { namesEvaluateTimeout } from './page-helpers.js';
import { routePhaseBreakdown } from './phase-ledger.js';
import { captureProfile, type ProfileResult } from './profile-capture.js';
import { mergeProfile } from './profile-merge.js';
import { proveDirectoryIndexAlias, proveRenderedQueryAlias } from './route-alias-proof.js';
import { capturedAt, claimRoute, decideRouteDevice, planRouteProfiles, type RouteCapture, type RouteClaim, type RouteDevice, type RouteProfiles } from './route-plan.js';
import { expectedPlayers, lacksPlayerVideo } from './player-swap.js';
import { STYLESHEET_LOAD_FAILURE } from './stylesheet-load.js';
import type { Viewport } from './types.js';

export async function captureRoute( run: CaptureRun, url: string, reuseOnly = false ): Promise< void > {
	const claim = await claimRoute( run, url, reuseOnly, Date.now() );
	if ( ! claim ) return;
	if ( ! reuseOnly && await resolveRouteAlias( run, claim ) ) return;
	const device = await decideRouteDevice( run, claim );
	if ( ! device ) return;
	const profiles = planRouteProfiles( run, claim, device );
	if ( await reuseSavedRoute( run, claim, profiles ) ) return;
	if ( reuseOnly ) return;
	const route = beginRouteCapture( run, claim, device, profiles );
	const builtIns = await captureBuiltInProfiles( run, route );
	await recoverIncompleteDeviceDocument( run, route, builtIns );
	await recapturePendingPlayers( run, route, builtIns );
	await captureAdditionalProfiles( run, route );
	joinPhoneOnlyStates( run, route );
	reconcileExternalOutcomes( route );
	if ( ! commitRoute( run, route ) ) return;
	await recordRoute( run, route );
	reportRoute( run, route );
}

/** A route that resolved to another route's document: queue that route and count this one done. */
function finishAlias( run: CaptureRun, url: string, target: string ): void {
	const { referenceRoutes, tally } = run;
	const { onRouteAlias, onProgress } = run.config.evidence;
	const targetRoute = run.queue.enqueue( target, run.inventory.frontier?.depths.get( url ) ?? 0, 'alias', url );
	// The alias's reference evidence belongs to the canonical route.
	if ( targetRoute ) {
		if ( run.queue.entry === url ) run.queue.entry = targetRoute;
		if ( referenceRoutes?.has( url ) ) referenceRoutes.add( targetRoute );
		if ( ! run.documentAliases.notified.has( url ) ) onRouteAlias?.( url, targetRoute );
	}
	tally.skipped++;
	sendLog( run.config.run.server, `[alias] ${ url } resolves to ${ target }` );
	tally.completed++;
	onProgress?.( tally.completed, run.inventory.urls.length, url );
}

/** Alias phase: true when the route ended here, as an alias or abandoned while recording one. */
async function resolveRouteAlias( run: CaptureRun, claim: RouteClaim ): Promise< boolean > {
	const { url, slug, existing } = claim;
	const { reflowViewports, routeComparison } = run.site;
	const { primaryRef } = run.inventory;
	let target = await proveDirectoryIndexAlias( run, url );
	if ( ! target && reflowViewports && routeComparison && ( run.config.run.force || ! existing?.deviceMode ) &&
		new URL( url ).search && ( ! primaryRef || documentRequestUrl( url ) !== documentRequestUrl( primaryRef ) ) ) {
		target = await proveRenderedQueryAlias( run, url );
	}
	if ( ! target ) return false;
	if ( ! run.lifecycle.commit( url ) ) return true;
	await run.artifacts.manifest.updateEntry( url, { slug, capturedAt: capturedAt(), redirectedTo: target } );
	finishAlias( run, url, target );
	return true;
}

/** Reuse phase: true when every profile's saved artifacts stand, so nothing loads. */
async function reuseSavedRoute( run: CaptureRun, claim: RouteClaim, profiles: RouteProfiles ): Promise< boolean > {
	const { url } = claim;
	if ( ! profiles.profiles.every( profile => ! profiles.planFor( profile ).needsLoad ) ) return false;
	// Abandoned-at-deadline routes record nothing a later export could trip on.
	if ( ! run.lifecycle.commit( url ) ) return true;
	run.inventory.routeBudget?.reuse( url );
	run.tally.reusedRoutes.add( url );
	run.tally.skipped++;
	sendLog( run.config.run.server, `[skip] ${ url } (artifacts exist)` );
	run.tally.completed++;
	run.config.evidence.onProgress?.( run.tally.completed, run.inventory.urls.length, url );
	return true;
}

/** Open the route's entry and register what its deadline keeps if a later profile is abandoned. */
function beginRouteCapture( run: CaptureRun, claim: RouteClaim, device: RouteDevice, profiles: RouteProfiles ): RouteCapture {
	const { url, slug, existing } = claim;
	const { force } = run.config.run;
	// `redirectedTo` is always written, so a URL that stopped redirecting
	// does not keep a prior run's alias (or absence) through the manifest's merge.
	const entry: ManifestEntry = { slug, capturedAt: capturedAt(), redirectedTo: undefined, phoneSentTo: profiles.reusedPhoneSentTo, externalRedirect: undefined, sourceAbsentStatus: undefined, sourceOutcomes: undefined, blockLosses: undefined, deviceMode: device.decision,
		documents: force ? {} : { ...existing?.documents }, profiles: force ? {} : { ...existing?.profiles } };
	const route: RouteCapture = { claim, device, profiles, entry, failures: [], merged: new Set(), playerSwaps: new Map() };
	run.lifecycle.partialCommits.set( url, abandonment => commitPartialRoute( run, route, abandonment ) );
	return route;
}

/** The deadline fired after some profiles merged: commit a snapshot of them and report the lost profiles. */
function commitPartialRoute( run: CaptureRun, route: RouteCapture, abandonment: Parameters< typeof routeProfileTimeoutDiagnostic >[ 2 ] ): string[] | undefined {
	const { url } = route.claim;
	const { entry, merged } = route;
	const { lifecycle, tally } = run;
	if ( ! merged.size || ! ( entry.html || entry.mobileHtml ) || entry.redirectedTo || entry.sourceOutcomes?.length ) return undefined;
	if ( run.inventory.routeBudget && ! run.inventory.routeBudget.commit( url ) ) return undefined;
	const lost = route.profiles.profiles.filter( profile => ! merged.has( profile.id ) && route.profiles.planFor( profile ).needsLoad ).map( profile => profile.id );
	// A snapshot: the abandoned route keeps unwinding, and nothing it does
	// afterwards reaches the manifest.
	const committed = structuredClone( entry );
	const failures: FailureEntry[] = [
		...route.failures,
		...lost.map( id => ( {
			url, viewport: id, stage: 'deadline' as const, error: routeProfileTimeoutDiagnostic( url, lifecycle.deadlineMs, abandonment, id ).reason, timestamp: capturedAt(), attempt: 1,
		} ) ),
	];
	const { manifest } = run.artifacts;
	lifecycle.partialCommitWrites.push( ( async () => {
		for ( const failure of failures ) await manifest.recordFailure( failure );
		await manifest.updateEntry( url, committed );
	} )() );
	tally.captured++;
	tally.completed++;
	sendLog( run.config.run.server, `[degraded] ${ url } (route deadline; ${ merged.size } completed profile(s) kept)` );
	run.config.evidence.onProgress?.( tally.completed, run.inventory.urls.length, url );
	return lost;
}

/** Merge one completed profile into the route, unless the route was abandoned meanwhile. */
function acceptProfile( run: CaptureRun, route: RouteCapture, viewport: Viewport, result: ProfileResult ): boolean {
	const { url } = route.claim;
	// Abandoned at the deadline: nothing from a later-settling profile is merged.
	if ( ! run.lifecycle.deadlines.commit( url ) ) return false;
	route.merged.add( viewport.id );
	if ( result.playerSwaps ) route.playerSwaps.set( viewport.id, result.playerSwaps );
	if ( result.profileEntry.sharedChrome && ! result.additional ) run.site.sharedChrome.decisions.push( { url, profile: viewport.id, ...result.profileEntry.sharedChrome } );
	route.failures.push( ...result.failures );
	if ( mergeProfile( route, viewport, result.profileEntry, result.additional, mergeContext( run ) ) ) route.failures.push( {
		url, viewport: viewport.id, stage: 'goto', error: 'Source redirect aliases disagree across viewports', timestamp: new Date().toISOString(), attempt: 1,
	} );
	return true;
}

const mergeContext = ( run: CaptureRun ) => ( { server: run.config.run.server, withdrawSourceProfile: run.config.evidence.withdrawSourceProfile } );

/**
 * The built-in profiles run concurrently unless memory admission finds no
 * room for a second profile: the memory now available must still cover every
 * running route's reservation plus one more route-sized share. Either way each
 * is merged, in profile order, as soon as it completes, so a route abandoned
 * at its deadline keeps the profiles that finished.
 */
async function captureBuiltInProfiles( run: CaptureRun, route: RouteCapture ): Promise< Viewport[] > {
	const { url } = route.claim;
	const { admission } = run;
	const builtIns = ( [ 'desktop', 'mobile' ] as const )
		.map( id => route.profiles.profiles.find( profile => profile.id === id ) )
		.filter( ( profile ): profile is Viewport => Boolean( profile ) );
	const pending = builtIns.length > 1 && admission.enabled && ! admission.roomForParallelProfiles( admission.kind( url ) )
		? undefined
		: builtIns.map( viewport => captureProfile( run, route, viewport ) );
	for ( const result of pending ?? [] ) result.catch( orElse( undefined ) );
	for ( let index = 0; index < builtIns.length; index++ ) {
		const viewport = builtIns[ index ]!;
		const result = pending ? await pending[ index ] : await captureProfile( run, route, viewport );
		if ( ! result || ! acceptProfile( run, route, viewport, result ) ) continue;
		if ( viewport.id === 'desktop' && route.entry.html && ! route.profiles.additionalDeclared ) {
			const before = route.profiles.profiles.length;
			route.profiles.declareAdditional( readFileSync( join( run.config.run.outputDir, route.entry.html ), 'utf8' ) );
			for ( const profile of route.profiles.profiles.slice( before ) ) run.config.evidence.declareSourceProfile?.( url, profile );
		}
	}
	return builtIns;
}

/**
 * Only now do both fully serialized device documents exist. Retry a
 * content-poor shell through the same capture owner, in a fresh context, with
 * all artifacts forced and a longer settling interval. Both raw artifacts stay
 * as evidence; responsive assembly uses the same assessment to ship only the
 * complete document if needed.
 */
async function recoverIncompleteDeviceDocument( run: CaptureRun, route: RouteCapture, builtIns: Viewport[] ): Promise< void > {
	const { entry } = route;
	const { outputDir } = run.config.run;
	if ( ! entry.html || ! entry.mobileHtml || entry.redirectedTo ) return;
	const assess = () => incompleteDeviceDocument(
		readFileSync( join( outputDir, entry.html! ), 'utf8' ),
		readFileSync( join( outputDir, entry.mobileHtml! ), 'utf8' )
	);
	const before = assess();
	if ( ! before ) return;
	const viewport = builtIns.find( profile => profile.id === before.device );
	const retry = viewport && await captureProfile( run, route, viewport, true );
	if ( retry ) {
		route.failures.push( ...retry.failures );
		if ( retry.playerSwaps ) route.playerSwaps.set( viewport!.id, retry.playerSwaps );
		mergeProfile( route, viewport!, retry.profileEntry, false, mergeContext( run ) );
	}
	const after = assess();
	const record = entry.profiles?.[ before.device ];
	if ( record ) {
		const diagnostic: ProfileDiagnostic = { code: 'device_document_incomplete', reason: JSON.stringify( { before, after: after ?? null, recovery: after ? 'single-document' : 'recaptured' } ) };
		( record.diagnostics ??= [] ).push( diagnostic );
		sendLog( run.config.run.server, `[${ diagnostic.code }] ${ route.claim.url }: ${ diagnostic.reason }` );
	}
}

/**
 * A player swapped its still for a video after a profile's document was taken,
 * so that document holds the still. Take it again, waiting for the video, and
 * every document of the route holds one player state (see player-swap.ts).
 */
async function recapturePendingPlayers( run: CaptureRun, route: RouteCapture, builtIns: Viewport[] ): Promise< void > {
	const { entry, playerSwaps } = route;
	const expected = entry.redirectedTo ? undefined : expectedPlayers( playerSwaps.values() );
	if ( ! expected ) return;
	route.expectedPlayers = expected;
	for ( const viewport of builtIns ) {
		const swaps = playerSwaps.get( viewport.id );
		if ( ! swaps || ! lacksPlayerVideo( swaps, expected ) ) continue;
		sendLog( run.config.run.server, `[retry] a player replaced its still with a video after the document was taken for ${ route.claim.url } (${ viewport.id }); using a fresh context` );
		const retry = await captureProfile( run, route, viewport, true );
		if ( ! retry ) continue;
		route.failures.push( ...retry.failures );
		if ( ! retry.profileEntry.html && ! retry.profileEntry.mobileHtml ) {
			// The first document stands; say that it holds the still.
			const diagnostic: ProfileDiagnostic = { code: 'player_video_unmounted', reason: `${ route.claim.url } (${ viewport.id }): a player replaced its still with a video after this document was taken, and taking it again saved no document` };
			const record = entry.profiles?.[ viewport.id ];
			if ( record ) ( record.diagnostics ??= [] ).push( diagnostic );
			sendLog( run.config.run.server, `[${ diagnostic.code }] ${ diagnostic.reason }` );
			continue;
		}
		// The first document's losses do not describe the one that replaces it.
		entry.blockLosses = entry.blockLosses?.filter( loss => loss.profile !== viewport.id );
		mergeProfile( route, viewport, retry.profileEntry, false, mergeContext( run ) );
	}
}

async function captureAdditionalProfiles( run: CaptureRun, route: RouteCapture ): Promise< void > {
	for ( const viewport of route.profiles.profiles.filter( profile => ! [ 'desktop', 'mobile' ].includes( profile.id ) ) ) {
		const result = await captureProfile( run, route, viewport );
		if ( result ) acceptProfile( run, route, viewport, result );
	}
}

/**
 * Reflow-only: phone-only control states from the device-mode probe join the
 * entrypoint's report, as a phone pass's report would have.
 */
function joinPhoneOnlyStates( run: CaptureRun, route: RouteCapture ): void {
	const { entry } = route;
	const { phoneInteractions } = run.site;
	if ( phoneInteractions && route.device.decision?.mode !== 'dual' && entry.html && ! entry.redirectedTo && documentRequestUrl( route.claim.url ) === documentRequestUrl( phoneInteractions.url ) ) {
		storePanelBoxTrees( run.config.run.outputDir, phoneInteractions.report, run.profiles.viewports );
		entry.interactions = mergeInteractionReports( entry.interactions, phoneInteractions.report );
		run.site.phoneInteractions = undefined;
	}
}

/** Every profile observed the same external boundary, or the route fails. */
function reconcileExternalOutcomes( route: RouteCapture ): void {
	const { entry, failures } = route;
	const { url } = route.claim;
	if (!entry.sourceOutcomes?.length) return;
	if (failures.length || entry.html || entry.mobileHtml || entry.redirectedTo || entry.sourceOutcomes.length !== route.profiles.profiles.length ||
		new Set(entry.sourceOutcomes.map(boundaryIdentity)).size !== 1) {
		failures.push({url, viewport: 'all', stage: 'goto', error: 'External source outcomes are incomplete or disagree across viewports', timestamp: capturedAt(), attempt: 1});
	} else {
		entry.externalRedirect = true;
		// A fresh external observation cannot retain an earlier local document.
		entry.html = undefined; entry.mobileHtml = undefined; entry.desktop = undefined; entry.mobile = undefined; entry.cleanup = undefined;
	}
}

/**
 * A route abandoned at the time budget's deadline records nothing. One
 * abandoned at its per-route deadline recorded its completed profiles, if
 * any, when the deadline fired; nothing it did afterwards is recorded.
 */
function commitRoute( run: CaptureRun, route: RouteCapture ): boolean {
	if ( ! run.lifecycle.commit( route.claim.url ) ) return false;
	run.lifecycle.partialCommits.delete( route.claim.url );
	return true;
}

async function recordRoute( run: CaptureRun, route: RouteCapture ): Promise< void > {
	const { entry, failures } = route;
	const { url, slug } = route.claim;
	const { outputDir } = run.config.run;
	// One failed device document invalidates the route, not merely that
	// profile. No styled sibling may make an unproven route exportable.
	if ( failures.some( failure => failure.error.startsWith( STYLESHEET_LOAD_FAILURE ) ) ) {
		for ( const viewport of route.profiles.profiles ) {
			for ( const path of Object.values( route.profiles.planFor( viewport ).paths ) ) rmSync( path, { force: true } );
			rmSync( join( outputDir, 'box-tree', `${ slug }.${ viewport.id }.json` ), { force: true } );
		}
		rmSync( join( outputDir, 'box-tree', `${ slug }.json` ), { force: true } );
		rmSync( join( outputDir, 'box-tree', `${ slug }.mobile.json` ), { force: true } );
		for ( const key of Object.keys( entry ) ) delete ( entry as unknown as Record<string, unknown> )[ key ];
		Object.assign( entry, { slug, capturedAt: capturedAt() } );
	}
	for ( const f of failures ) {
		await run.artifacts.manifest.recordFailure( f );
	}
	await run.artifacts.manifest.updateEntry( url, entry );
}

function reportRoute( run: CaptureRun, route: RouteCapture ): void {
	const { entry, failures } = route;
	const { url } = route.claim;
	const { server } = run.config.run;
	const { tally } = run;
	if (entry.externalRedirect) {
		tally.skipped++;
		sendLog(server, `[external] ${url} (observed initial-document boundary; destination not fetched)`);
		tally.completed++; run.config.evidence.onProgress?.(tally.completed, run.inventory.urls.length, url);
		return;
	}
	if ( entry.redirectedTo && !failures.length ) {
		finishAlias( run, url, entry.redirectedTo );
		return;
	}
	if ( entry.dismissed && entry.dismissed.length > 0 ) {
		sendLog( server, `[overlay] ${ url } dismissed ${ entry.dismissed.length } (${ entry.dismissed.map( ( d ) => d.method ).join( ',' ) })` );
	}
	const sourceUrl = run.config.inventory.entryRedirectedFrom ?? run.inventory.entrypoint;
	if ( sourceUrl && sourceUrl !== url && run.queue.entry === url && failures.some( failure => failure.error === SIGN_IN_GATE_FAILURE ) ) {
		// failure-class: operational
		throw new SourceLoginRequiredError( { sourceUrl, targetUrl: url } );
	}
	classifyRouteOutcome( run, route );
	if ( ( entry.html || entry.mobileHtml ) && ! entry.redirectedTo ) {
		const documents = [ entry.html, entry.mobileHtml, ...Object.values( entry.profiles ?? {} ).map( profile => profile.html ) ];
		run.config.evidence.onRouteCaptured?.( url, [ ...new Set( documents.filter( ( path ): path is string => Boolean( path ) ) ) ], resource => run.artifacts.resourceStore.has( resource ), entry.interactions, entry.profiles );
	}
	tally.completed++;
	const routeMs = Date.now() - route.claim.startedAt;
	const routePhases = routePhaseBreakdown( Object.values( entry.profiles ?? {} ).map( profile => profile.phases ), routeMs );
	process.stderr.write( `[timing] route-phases ${ JSON.stringify( { url, ...routePhases, documents: run.config.source.governors?.documentLoads.route( url ) } ) }\n` );
	process.stderr.write( `[timing] route ${ routeMs }ms ${ url }\n` );
	run.config.evidence.onProgress?.( tally.completed, run.inventory.urls.length, url );
}

/** Captured, skipped as absent, degraded with saved HTML, or failed; and memory calibration. */
function classifyRouteOutcome( run: CaptureRun, route: RouteCapture ): void {
	const { entry, failures } = route;
	const { url } = route.claim;
	const { server } = run.config.run;
	const { tally, admission } = run;
	const absentFailures = failures.filter( ( failure ) => isAbsentDocumentError( failure.error ) );
	const captureFailures = isSourceCaptureUrl( url, run.config.inventory.primaryUrl )
		? failures
		: failures.filter( ( failure ) => ! isAbsentDocumentError( failure.error ) );
	// Capture work spent the memory being measured even if a profile or
	// stage failed. Reused artifacts, absent documents and redirect aliases
	// do not calibrate. Plain routes calibrate only once a sample was
	// attributed to their kind.
	if ( admission.enabled && ( entry.html || entry.mobileHtml || absentFailures.length === 0 ) && ! entry.redirectedTo ) {
		admission.calibrate( admission.kind( url ) );
	}
	if ( failures.length === 0 ) {
		tally.captured++;
		sendLog( server, `[ok] ${ url }` );
	} else if ( captureFailures.length === 0 && absentFailures.length > 0 ) {
		run.inventory.frontier?.diagnostics.push({code: 'linked_page_outcome_unproven', url, reason: `${absentFailures[0].error}; source-error/non-HTML frozen outcome is not implemented`});
		tally.skipped++;
		sendLog( server, `[skip] ${ url } (${ absentFailures[ 0 ].error })` );
	} else if ( entry.html && ! entry.redirectedTo ) {
		// Saved HTML is a captured route. The failed stages are findings on it
		// (`route_capture_degraded`, projected by export from failures.json),
		// not a failed route.
		tally.captured++;
		sendLog( server, `[degraded] ${ url } (${ failures.length } stage failures; HTML saved)` );
	} else {
		tally.failedRoutes.add( url );
		const forbidden = entry.html || entry.mobileHtml || entry.redirectedTo ? undefined : forbiddenDocumentStatus( failures );
		if ( forbidden ) tally.forbiddenRoutes.set( url, forbidden );
		if ( ! tally.retriedRoutes.has( url ) && captureFailures.every( namesEvaluateTimeout ) ) tally.timedOutRoutes.add( url );
		sendLog( server, `[fail] ${ url } (${ captureFailures.length } failures)` );
	}
}
