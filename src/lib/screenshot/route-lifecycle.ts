/**
 * Route lifecycle: per-route deadlines (#817), the contexts each running
 * route holds open, and the partial commits that keep completed profiles when
 * a deadline abandons a later one.
 */
import type { SourceRequestGovernors } from '../source-request-governor.js';
import type { BrowserContext } from 'playwright';
import type { SourceLoginRequiredError } from '../access-gate.js';
import { orElse } from '../failure-class.js';
import type { RouteDiagnostic } from '../capture-export-routes.js';
import { RouteDeadlines, RouteTimeBudget, routeProfileTimeoutDiagnostic, routeTimeoutDiagnostic, type RouteDeadlineAbandonment } from '../capture-time-budget.js';
import { announce } from './capture-log.js';
import type { CaptureLogSink } from './types.js';

/** Commit a running route's completed profiles at its deadline; the lost profile ids, or undefined when nothing completed. */
export type PartialRouteCommit = ( abandonment: RouteDeadlineAbandonment ) => string[] | undefined;

export class RouteLifecycle {
	readonly deadlines: RouteDeadlines;
	/** Capture returned: no route may start, track a context or relaunch the browser. */
	closing = false;
	loginError?: SourceLoginRequiredError;
	private signalLogin!: () => void;
	readonly loginRequired = new Promise< void >( resolve => { this.signalLogin = resolve; } );

	refuseLogin( error: SourceLoginRequiredError ): void {
		if ( this.stopping() ) return;
		this.loginError = error;
		this.closing = true;
		this.signalLogin();
	}
	// Route-level `route_capture_timeout` rows: routes the deadline abandoned
	// before any profile completed. They count as failed routes.
	readonly deadlineRows: RouteDiagnostic[] = [];
	// Profile-level rows of routes the deadline abandoned after at least one
	// profile completed: those routes keep their completed profiles.
	readonly profileDeadlineRows: RouteDiagnostic[] = [];
	readonly partialCommits = new Map< string, PartialRouteCommit >();
	readonly partialCommitWrites: Promise< void >[] = [];
	// Contexts a route leaves open: the deadline closes them so its in-flight
	// waits fail instead of running on unwitnessed.
	private readonly contexts = new Map< string, Set< BrowserContext > >();

	constructor( readonly deadlineMs: number, private readonly routeBudget: RouteTimeBudget | undefined, server: CaptureLogSink | undefined, entrypoint: string | undefined, governors?: SourceRequestGovernors ) {
		this.deadlines = new RouteDeadlines( deadlineMs, ( url, abandonment ) => {
			const lostProfiles = this.partialCommits.get( url )?.( abandonment );
			this.partialCommits.delete( url );
			if ( lostProfiles ) this.profileDeadlineRows.push( ...lostProfiles.map( id => routeProfileTimeoutDiagnostic( url, deadlineMs, abandonment, id ) ) );
			else this.deadlineRows.push( routeTimeoutDiagnostic( url, deadlineMs, abandonment ) );
			const profile = abandonment.profile ? ` (${ abandonment.profile })` : '';
			const kept = lostProfiles ? `; kept its completed profiles${ lostProfiles.length ? `, lost ${ lostProfiles.join( ', ' ) }` : '' }` : '';
			announce( server, `[deadline] ${ url } abandoned at the ${ deadlineMs }ms route deadline during the "${ abandonment.phase }" phase${ profile }${ kept }` );
			for ( const context of this.contexts.get( url ) ?? [] ) void context.close().catch( orElse( undefined ) );
			this.contexts.delete( url );
		}, entrypoint, governors && (( url, callback, ms ) => governors.forOrigin( url ).scheduleTimeout( callback, ms )) );
	}

	/** The capture or its time budget is stopping: nothing may relaunch the browser. */
	stopping(): boolean {
		return this.closing || Boolean( this.routeBudget?.abandoning );
	}

	/** Capture returned, the run budget is abandoning, or this route lost its deadline. */
	retired( url: string ): boolean {
		return this.stopping() || ! this.deadlines.commit( url );
	}

	/** Whether a route may record its outcome: the time budget and its deadline still hold. */
	commit( url: string ): boolean {
		if ( this.loginError || ( this.routeBudget && ! this.routeBudget.commit( url ) ) ) return false;
		return this.deadlines.commit( url );
	}

	track( url: string, context: BrowserContext ): void {
		// Context acquisition can settle after the route lost its slot.
		if ( this.retired( url ) ) {
			void context.close().catch( orElse( undefined ) );
			return;
		}
		let contexts = this.contexts.get( url );
		if ( ! contexts ) this.contexts.set( url, contexts = new Set() );
		contexts.add( context );
	}

	untrack( url: string, context: BrowserContext ): void {
		const contexts = this.contexts.get( url );
		if ( ! contexts ) return;
		contexts.delete( context );
		if ( ! contexts.size ) this.contexts.delete( url );
	}

	/** The phase a still-running route entered last, so a deadline abandonment names it. */
	note( url: string, profile: string, phase: string ): void {
		this.deadlines.note( url, phase, profile );
	}
}
