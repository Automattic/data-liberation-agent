/**
 * Pool phase: one continuous pool of route workers on the shared browser.
 *
 * Each turn expands links from completed routes (link-expansion.ts), reorders
 * pending routes once the entrypoint released them, restarts an idle browser
 * at a segment boundary, then admits routes while concurrency, memory, the
 * time budget and the deadlines allow. A route whose server response already
 * proved it missing (404/410) is recorded absent at admission, as link
 * inspection records an absent link, and starts no browser work. Once nothing
 * is left to run, a route that only evaluate timeouts failed is captured once
 * more, alone. A redirect hands entry priority to its target, even if that
 * target was already queued behind other routes.
 */
import { logCaptureMemory } from '../capture-memory.js';
import { orElse } from '../failure-class.js';
import { slugify } from '../url/index.js';
import { isSourceCaptureUrl } from './absent-document.js';
import { sendLog } from './capture-log.js';
import type { CaptureRun } from './capture-run.js';
import { expandDeferredLinks, expandLinks } from './link-expansion.js';
import { captureRoute } from './route-capture.js';
import { capturedAt } from './route-plan.js';
import type { RouteKind } from './route-admission.js';

/** The pool's position in the route queue and its running routes. */
export interface RoutePool {
	/** Index of the next route to admit; routes before it started, were reused or were deferred. */
	cursor: number;
	finished: string[];
	/** Routes `deferRoute` took out of the pass whose links are not yet expanded. */
	deferred: string[];
	running: Set< Promise< void > >;
	runningKinds: Map< Promise< void >, RouteKind >;
	waitingForDeferral?: Promise< void >;
	settled: Set< string >;
	// Successors are admitted once the entrypoint's rendered links are expanded,
	// or when it settles if it never published them.
	entryLinksExpanded: boolean;
	/** Routes after the entrypoint wait for its links before admission. */
	entryFirst: boolean;
	pendingPrioritized: boolean;
	startedAt: number;
}

export async function runRoutePool( run: CaptureRun ): Promise< void > {
	const { config, inventory, tally } = run;
	// Reuse before admission: checkpoints must not lose existing pages just
	// because the clock/reserve prevents starting another browser route.
	if ( config.inventory.timeBudget?.checkpoint && ! config.run.force ) {
		for ( const url of inventory.urls ) await captureRoute( run, url, true );
	}
	const pool: RoutePool = {
		cursor: 0,
		finished: [ ...tally.reusedRoutes ],
		deferred: [],
		running: new Set(),
		runningKinds: new Map(),
		settled: new Set( tally.reusedRoutes ),
		entryLinksExpanded: false,
		entryFirst: Boolean( config.pool.groupLinkedRoutes || ( config.pool.prioritizePendingRoutes
			&& ! inventory.routeBudget?.fits( inventory.urls.filter( url => ! tally.reusedRoutes.has( url ) ).length, config.run.concurrency ) ) ),
		pendingPrioritized: ! config.pool.prioritizePendingRoutes,
		startedAt: Date.now(),
	};
	const timer = run.admission.enabled ? setInterval( run.admission.sample, 100 ) : undefined;
	try {
		while ( await poolTurn( run, pool ) );
	} finally {
		if ( timer ) clearInterval( timer );
		await ( inventory.routeBudget ? inventory.routeBudget.drain( pool.running ) : Promise.allSettled( pool.running ) );
	}
	// Budget closure still offers completed links to the frontier so rejected
	// targets retain diagnostics, including routes completed during drain.
	if ( pool.finished.length ) await expandLinks( run, pool, pool.finished.splice( 0 ) );
	if ( pool.deferred.length ) await expandDeferredLinks( run, pool, pool.deferred.splice( 0 ) );
}

const redirectedEntry = ( run: CaptureRun ): string | undefined =>
	( run.config.inventory.entryRedirectedFrom || run.queue.entry !== run.queue.initialEntry ) ? run.queue.entry : undefined;

const entryReleased = ( run: CaptureRun, pool: RoutePool ): boolean =>
	! run.queue.entry || pool.settled.has( run.queue.entry ) || ( ! redirectedEntry( run ) && pool.entryLinksExpanded );

/** One turn of the pool; false once nothing can make progress. */
async function poolTurn( run: CaptureRun, pool: RoutePool ): Promise< boolean > {
	const { urls, frontier, routeBudget } = run.inventory;
	const { deadlines } = run.lifecycle;
	while ( pool.finished.length || pool.deferred.length ) {
		if ( pool.finished.length ) await expandLinks( run, pool, pool.finished.splice( 0 ) );
		if ( pool.deferred.length ) await expandDeferredLinks( run, pool, pool.deferred.splice( 0 ) );
	}
	const entryDocument = run.entryLinks.document;
	if ( pool.entryFirst && ! redirectedEntry( run ) && ! entryReleased( run, pool ) && entryDocument ) {
		// The same expansion and grouping its serialized documents get at
		// completion; links only those documents hold are expanded then.
		if ( frontier ) await expandLinks( run, pool, [], { url: run.queue.entry!, document: entryDocument } );
		pool.entryLinksExpanded = true;
		process.stderr.write( `[timing] entry-admission ${ Date.now() - pool.startedAt }ms ${ run.queue.entry } (rendered link evidence)\n` );
		if ( pool.finished.length ) return true;
	}
	if ( entryReleased( run, pool ) && ! pool.pendingPrioritized ) {
		pool.pendingPrioritized = true;
		const from = Math.max( 1, pool.cursor );
		urls.splice( from, urls.length - from, ...run.config.pool.prioritizePendingRoutes!( urls.slice( from ) ) );
	}
	// Completions during asynchronous expansion/probing must be expanded
	// before their newly freed slots admit another route.
	if ( pool.finished.length ) return true;
	await restartIdleBrowser( run, pool );
	await admitRoutes( run, pool );
	// A route deferred at admission still links somewhere: expand it next turn.
	if ( pool.finished.length || pool.deferred.length ) return true;
	const progress = new Set( pool.running );
	if ( pool.entryFirst && ! redirectedEntry( run ) && ! entryReleased( run, pool ) && pool.running.size ) progress.add( run.entryLinks.ready );
	// A route admitted while memory admission ramps waits for the last one to show its memory.
	const ramped = run.admission.ramped();
	if ( ramped && pool.cursor < urls.length ) progress.add( ramped );
	if ( pool.waitingForDeferral && pool.cursor < urls.length && ! routeBudget?.closed() && ! deadlines.stalled ) progress.add( pool.waitingForDeferral );
	if ( ! progress.size ) return retryTimedOutRoute( run, pool );
	if ( ! routeBudget ) await Promise.race( progress );
	else {
		await routeBudget.wait( progress );
		if ( await routeBudget.abandonIfDue( pool.running, () => run.browser.current.close().catch( orElse( undefined ) ) ) ) return false;
	}
	return true;
}

/**
 * Only restart an idle browser, and never start a route beyond its segment's
 * limit. Link expansion may have appended more work.
 */
async function restartIdleBrowser( run: CaptureRun, pool: RoutePool ): Promise< void > {
	const { browserRestartEvery } = run.config.run;
	if ( ! pool.running.size && pool.cursor < run.inventory.urls.length && browserRestartEvery > 0 && run.browser.urlsSinceRestart >= browserRestartEvery &&
		! run.inventory.routeBudget?.closed() && ! run.lifecycle.deadlines.stalled ) {
		await run.browser.restart();
	}
}

/** Asked once, at admission: a deferred route never starts in this pass, but its links are expanded. */
function deferred( run: CaptureRun, pool: RoutePool, url: string ): boolean {
	const { deferredRoutes } = run.tally;
	if ( ! deferredRoutes.has( url ) && run.config.pool.deferRoute?.( url ) ) {
		deferredRoutes.add( url );
		pool.deferred.push( url );
	}
	return deferredRoutes.has( url );
}

/** Asked once, at admission: a route the source proved missing is recorded absent, never started. */
async function recordedAbsent( run: CaptureRun, url: string ): Promise< boolean > {
	const { absentRoutes } = run.tally;
	if ( absentRoutes.has( url ) ) return true;
	const status = run.config.pool.sourceAbsentStatus?.( url );
	if ( ! status || isSourceCaptureUrl( url, run.config.inventory.primaryUrl ) ) return false;
	const { manifest } = run.artifacts;
	await manifest.updateEntry( url, { slug: manifest.getEntry( url )?.slug ?? await manifest.claimSlug( slugify( url ) ), capturedAt: capturedAt(), sourceAbsentStatus: status } );
	absentRoutes.add( url );
	run.tally.skipped++;
	sendLog( run.config.run.server, `[skip] ${ url } (HTTP ${ status } before capture)` );
	run.tally.completed++;
	run.config.evidence.onProgress?.( run.tally.completed, run.inventory.urls.length, url );
	return true;
}

/**
 * Whether the route at the cursor may start. Preserves pending order, but
 * lets unrelated work fill slots while a cluster waits for its verifier.
 * Failed/missing seeds fall back once idle.
 */
async function budgetAdmits( run: CaptureRun, pool: RoutePool ): Promise< boolean > {
	const { urls, routeBudget } = run.inventory;
	const { pool: poolConfig, source, run: runConfig } = run.config;
	pool.waitingForDeferral = poolConfig.waitForPendingRoute?.();
	let candidate = -1;
	const entry = redirectedEntry( run );
	if ( entry && ! entryReleased( run, pool ) ) {
		// The target may already be pending behind other routes. Give it
		// priority and wait for its outcome before admitting more work.
		if ( source.governors?.forOrigin( entry ).blockedClient ) return false;
		candidate = urls.indexOf( entry, pool.cursor );
	} else for ( let index = pool.cursor; index < urls.length; index++ ) {
		const url = urls[ index ]!;
		if ( run.tally.reusedRoutes.has( url ) || await recordedAbsent( run, url ) || deferred( run, pool, url ) || source.governors?.forOrigin( url ).blockedClient ) {
			urls.splice( pool.cursor++, 0, urls.splice( index, 1 )[ 0 ]! );
			continue;
		}
		if ( ( pool.running.size || pool.waitingForDeferral ) && poolConfig.pendingRoute?.( url ) ) continue;
		candidate = index;
		break;
	}
	if ( candidate < 0 ) return false;
	if ( candidate > pool.cursor ) urls.splice( pool.cursor, 0, urls.splice( candidate, 1 )[ 0 ]! );
	return pool.cursor < urls.length && ! run.lifecycle.deadlines.stalled
		&& ( ! pool.entryFirst || pool.cursor === 0 || entryReleased( run, pool ) || urls[ pool.cursor ] === entry )
		&& ( runConfig.browserRestartEvery <= 0 || run.browser.urlsSinceRestart < runConfig.browserRestartEvery )
		&& ( ! routeBudget || routeBudget.admits( urls[ pool.cursor ]!, pool.running.size + 1 ) );
}

async function admitRoutes( run: CaptureRun, pool: RoutePool ): Promise< void > {
	const { urls } = run.inventory;
	const { admission } = run;
	while ( await budgetAdmits( run, pool ) && pool.running.size < run.config.run.concurrency && admission.admit( admission.kind( urls[ pool.cursor ]! ), pool.runningKinds.values() ) ) {
		// The segment loop established chrome evidence before successor
		// admission. Keep that guarantee even when this pool never idles.
		if ( pool.cursor > 0 ) await run.site.sharedChrome.ensure();
		// The entry can publish a redirect while admission is awaiting a probe.
		const target = redirectedEntry( run );
		if ( target && ! entryReleased( run, pool ) && urls[ pool.cursor ] !== target ) return;
		startRoute( run, pool, urls[ pool.cursor++ ] );
	}
}

/** Capture one timed-out route again on the idle pool, inside the run's budget; false when none may start. */
function retryTimedOutRoute( run: CaptureRun, pool: RoutePool ): boolean {
	const { tally, lifecycle, inventory } = run;
	const [ url ] = tally.timedOutRoutes;
	if ( url === undefined || lifecycle.stopping() || lifecycle.deadlines.stalled || run.config.source.governors?.forOrigin( url ).blockedClient
		|| ( inventory.routeBudget && ! inventory.routeBudget.admits( url, 1 ) ) ) return false;
	tally.timedOutRoutes.delete( url );
	tally.retriedRoutes.add( url );
	// This attempt decides the route's outcome, so the first one no longer counts.
	tally.failedRoutes.delete( url );
	void run.artifacts.manifest.dropFailures( url );
	tally.completed--;
	sendLog( run.config.run.server, `[retry] ${ url } failed on evaluate timeouts only; capturing it once more with nothing else running` );
	startRoute( run, pool, url );
	return true;
}

function startRoute( run: CaptureRun, pool: RoutePool, url: string ): void {
	const { routeBudget } = run.inventory;
	const { admission, lifecycle } = run;
	const kind = admission.kind( url );
	run.browser.urlsSinceRestart++;
	routeBudget?.start( url );
	if ( admission.enabled ) process.stderr.write( `[memory-admission] ${ JSON.stringify( admission.diagnostic( kind, pool.running.size + 1, url ) ) }\n` );
	admission.start( kind, url );
	const pending = captureRoute( run, url ).finally( () => {
		if ( url === run.queue.initialEntry && redirectedEntry( run ) !== url ) pool.settled.add( url );
		lifecycle.partialCommits.delete( url );
		admission.release( kind, url );
		routeBudget?.finish( url, run.evidence.probeOverruns.get( url ) );
		// Only actual expiry may beat a redirect target's result. Resolving
		// the deadline during cleanup would mask its login rejection.
		lifecycle.deadlines.finish( url, redirectedEntry( run ) !== url );
		logCaptureMemory( 'route-complete', url );
	} ).then( () => {
		if ( admission.enabled ) admission.sample();
	} );
	// A deadline frees the slot even while abandoned work unwinds.
	const slot = Promise.race( [ pending, lifecycle.deadlines.start( url ) ] );
	pool.running.add( slot );
	pool.runningKinds.set( slot, kind );
	// Observe fatal rejection before browser cleanup.
	void slot.then( () => { pool.settled.add( url ); pool.running.delete( slot ); pool.runningKinds.delete( slot ); pool.finished.push( url ); }, () => {} );
}
