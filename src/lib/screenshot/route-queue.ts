import type { SiteRouteScope } from '../../platform/types.js';
import { routeInScope, scopedRouteKey } from '../url/route-scope.js';
import { documentRequestUrl, normalizedUrl } from '../url/route-key.js';
import type { LinkedFrontier } from './linked-frontier.js';

/**
 * The capture's route queue. A redirect alias's target joins the queue unless
 * its route is already in it, so each route is captured once however many URLs
 * redirect to it.
 */
export class RouteQueue {
	private readonly queued: Map< string, string >;

	constructor( readonly urls: string[], private readonly frontier: LinkedFrontier | undefined, private readonly routeScope: SiteRouteScope | undefined ) {
		this.queued = new Map( urls.map( url => [ normalizedUrl( scopedRouteKey( url, routeScope ) ), url ] ) );
	}

	/** Queue `target`; the route that owns its identity, or undefined when it is out of scope or not admitted. */
	enqueue( target: string, depth: number, ownership: 'linked' | 'alias' = 'linked', redirectFrom?: string ): string | undefined {
		if (!routeInScope(target, this.routeScope)) return;
		const key = scopedRouteKey(target, this.routeScope);
		const identity = normalizedUrl(key);
		const existing = this.queued.get(identity);
		// A slash redirect must replace its own request address, but must not
		// replace a different route that already owns the destination identity.
		if (existing !== undefined && (existing !== redirectFrom || documentRequestUrl(existing) === key)) return existing;
		if (this.frontier && !this.frontier.admit(key, depth, Date.now(), ownership, redirectFrom)) return;
		if (this.frontier) target = key;
		this.queued.set(identity, target);
		this.urls.push(target);
		return target;
	}
}
