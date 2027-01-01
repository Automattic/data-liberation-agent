import type { SiteRouteScope } from '../../platform/types.js';
import { RouteSpellings, routeInScope, scopedRouteKey } from '../url/route-scope.js';
import { documentRequestUrl, normalizedUrl } from '../url/route-key.js';
import type { LinkedFrontier } from './linked-frontier.js';

/**
 * The capture's route queue. A redirect alias's target joins the queue unless
 * its route is already in it, so each route is captured once however many URLs
 * redirect to it.
 */
export class RouteQueue {
	private readonly queued: Map< string, string >;
	readonly initialEntry: string | undefined;
	/** Route currently responsible for producing the entry document. */
	entry: string | undefined;

	constructor( readonly urls: string[], private readonly frontier: LinkedFrontier | undefined, private readonly routeScope: SiteRouteScope | undefined, private readonly spellings = new RouteSpellings( routeScope ) ) {
		this.initialEntry = this.entry = urls[ 0 ];
		this.queued = new Map( urls.map( url => [ normalizedUrl( scopedRouteKey( url, routeScope ) ), url ] ) );
	}

	/** Queue `target`; the route that owns its identity, or undefined when it is out of scope or not admitted. */
	enqueue( target: string, depth: number, ownership: 'linked' | 'alias' = 'linked', redirectFrom?: string ): string | undefined {
		if (!routeInScope(target, this.routeScope)) return;
		const identity = normalizedUrl(scopedRouteKey(target, this.routeScope));
		const existing = this.queued.get(identity);
		// A slash or spelling redirect must replace its own request address, but
		// must not replace a different route that already owns the destination identity.
		if (existing !== undefined && existing !== redirectFrom) return existing;
		const address = existing === undefined ? this.spellings.of(target) : this.spellings.redirect(target);
		if (existing !== undefined && documentRequestUrl(existing) === address) return existing;
		if (this.frontier && !this.frontier.admit(address, depth, Date.now(), ownership, redirectFrom)) return;
		if (this.frontier) target = address;
		this.queued.set(identity, target);
		this.urls.push(target);
		return target;
	}
}
