import { documentRequestUrl, normalizedUrl } from '../url/route-key.js';
import type { SiteRouteScope } from '../../platform/types.js';
import { RouteSpellings, routeInScope, scopedRouteKey, validateRouteScope } from '../url/route-scope.js';
import { ROUTE_OMITTED_BY_BUDGET, ROUTE_OMITTED_BY_TEMPLATE_SAMPLING, routeBudgetReason } from '../route-budget.js';
import type { CanonicalRouteAlias } from '../route-aliases.js';
import { actionUrlExclusion, platformRuntimeExclusion } from '../url/action-url.js';
import { isNonDocumentUrl } from '../extraction/sitemap.js';
import type { DiagnosticCode } from '../diagnostics/codes.js';
import { onSiteOrigin } from './same-origin.js';

/** A link target that names a resource, never a page: owned by media or resource acquisition, not route capture. */
export const NON_DOCUMENT_URL = 'non_document_url' as const satisfies DiagnosticCode;

/** Why a route whose server response was read is no page of its own. */
export type NonPage = Pick<FrontierDiagnostic, 'code' | 'reason'>;

export interface LinkedPageLimits {
	maxPages?: number;
	maxDepth?: number;
	/** Bounds new linked-route admission, not completion of admitted captures; zero closes admission immediately. */
	timeoutMs?: number;
}
export interface FrontierDiagnostic {
	code: DiagnosticCode;
	url: string;
	reason: string;
}

export interface LinkedPageCoverage {
	limits: Required<LinkedPageLimits>;
	requiredUrls: string[];
	scheduled: number;
	diagnostics: FrontierDiagnostic[];
	/** Links to these routes were counted as satisfied by their canonical route, which the capture already holds. */
	aliasedTo?: CanonicalRouteAlias[];
}

/** Discovery dedupes slash variants while retaining the first request address. */
export class LinkedFrontier {
	readonly required = new Set<string>();
	readonly depths = new Map<string, number>();
	/** Link targets resolved to their canonical route instead of scheduled as their own page. */
	readonly aliased = new Map<string, string>();
	readonly diagnostics: FrontierDiagnostic[] = [];
	readonly limits: Required<LinkedPageLimits>;
	private readonly deadline: number;
	private readonly routeIdentities = new Map<string, string>();
	private readonly staticAliasAddresses = new Set<string>();
	private readonly capturePageLimit?: number;
	private readonly templateSample?: (url: string) => string | undefined;
	private readonly nonPage?: (url: string) => NonPage | undefined;

	constructor(limits: LinkedPageLimits & {capturePageLimit?: number; templateSample?: (url: string) => string | undefined; nonPage?: (url: string) => NonPage | undefined} = {}, now = Date.now(), private readonly routeScope?: SiteRouteScope,
		/** Routes dropped before capture because their rel=canonical is another inventory route. */
		private aliases: ReadonlyMap<string, string> = new Map(),
		private aliasRecords: readonly CanonicalRouteAlias[] = [],
		private readonly runtime?: { sourceUrl: string; runtimePaths?: readonly string[] },
		private readonly spellings = new RouteSpellings(routeScope)) {
		for (const alias of aliasRecords) if (alias.staticFiles) this.staticAliasAddresses.add(this.spellings.of(alias.url));
		this.capturePageLimit = limits.capturePageLimit;
		this.templateSample = limits.templateSample;
		this.nonPage = limits.nonPage;
		if (routeScope) validateRouteScope(routeScope);
		this.limits = {
			maxPages: limits.maxPages ?? 256,
			maxDepth: limits.maxDepth ?? 8,
			timeoutMs: limits.timeoutMs ?? 1_800_000,
		};
		for (const [name, value] of Object.entries(this.limits)) {
			if (!Number.isSafeInteger(value) || value < (name === 'maxPages' ? 1 : 0)) throw new Error(`Invalid linked-page ${name}`);
		}
		this.deadline = now + this.limits.timeoutMs;
	}

	/** Static aliases can introduce a query-free target that is not yet in the queue. */
	staticAliasTarget( url: string ): string {
		if (!this.staticAliasAddresses.size) return url;
		const address = this.spellings.of( url );
		const target = this.aliases.get( address );
		if ( target === undefined || !this.staticAliasAddresses.has( address ) ) return url;
		this.aliased.set( address, target );
		return target;
	}

	registerAliases( aliases: readonly CanonicalRouteAlias[] ): void {
		this.aliases = new Map( [ ...this.aliases, ...aliases.map( ( { url, canonicalUrl } ) => [ this.spellings.of( url ), this.spellings.of( canonicalUrl ) ] as const ) ] );
		for (const alias of aliases) if (alias.staticFiles) this.staticAliasAddresses.add(this.spellings.of(alias.url));
		this.aliasRecords = [ ...this.aliasRecords, ...aliases ];
	}

	admit(url: string, depth: number, now = Date.now(), ownership: 'linked' | 'inventory' | 'alias' = 'linked', redirectFrom?: string): boolean {
		if (!routeInScope(url, this.routeScope)) return false;
		const runtime = this.runtime && platformRuntimeExclusion(url, this.runtime.sourceUrl, this.runtime.runtimePaths);
		if (runtime) {
			this.omit(runtime.url, runtime.code, runtime.reason);
			return false;
		}
		// A scheme-only variant of a linked route (http:// of an https entry) is
		// that route: key it on the entry origin so it never becomes a new page.
		if (ownership === 'linked' && this.runtime) url = documentRequestUrl(onSiteOrigin(url, this.runtime.sourceUrl)?.href ?? url);
		url = this.spellings.of(url);
		// A link to a route whose server-HTML canonical is another inventory route
		// counts as a link to that route: the capture holds its document, so the
		// alias never spends budget and its canonical carries the evidence.
		const aliasTarget = this.aliases.get(url);
		if (aliasTarget !== undefined) {
			if (!this.aliased.has(url)) this.aliased.set(url, aliasTarget);
			url = aliasTarget;
		}
		// Never visited, so never required evidence and never spending budget.
		const action = actionUrlExclusion(url);
		if (action) {
			this.omit(url, action.code, action.reason);
			return false;
		}
		if (isNonDocumentUrl(url)) {
			this.omit(url, NON_DOCUMENT_URL, 'URL identifies a non-document resource');
			return false;
		}
		const nonPage = this.nonPage?.(url);
		if (nonPage) {
			this.omit(url, nonPage.code, nonPage.reason);
			return false;
		}
		const owner = this.routeIdentities.get(this.identity(url));
		// Only a redirect replacing its own identity (for example /a -> /a/)
		// may bypass identity membership. Another admitted route owns its target.
		const replacesSelf = ownership === 'alias' && redirectFrom !== undefined && owner === redirectFrom;
		if ((owner !== undefined && !replacesSelf) || this.depths.has(url) || (ownership === 'linked' && this.required.has(url))) return false;
		this.required.add(url);
		// The caller's route budget bounds every new route: adapter inventory and
		// linked discovery alike. A proven redirect continues a route already
		// admitted (the redirecting address is recorded as an alias, not a page),
		// so it does not spend budget and an in-budget route never loses its target.
		if (ownership !== 'alias' && this.capturePageLimit !== undefined && this.depths.size >= this.capturePageLimit) {
			this.omit(url, ROUTE_OMITTED_BY_BUDGET, routeBudgetReason(this.capturePageLimit));
			return false;
		}
		// A template sample replaces the count: a linked route that does not seed
		// its template group is intentionally left to derivation or HTTP acquisition.
		const sampledOut = ownership === 'linked' ? this.templateSample?.(url) : undefined;
		if (sampledOut !== undefined) {
			this.omit(url, ROUTE_OMITTED_BY_TEMPLATE_SAMPLING, sampledOut);
			return false;
		}
		// Adapter inventory is already discovered and an alias continues an
		// admitted route; only linked discovery spends the frontier's own limits.
		const reason = ownership !== 'linked' ? undefined :
			now >= this.deadline ? `timeoutMs=${this.limits.timeoutMs} exhausted` :
			depth > this.limits.maxDepth ? `depth=${depth} exceeds maxDepth=${this.limits.maxDepth}` :
			this.depths.size >= this.limits.maxPages ? `maxPages=${this.limits.maxPages} exhausted; ${this.depths.size} addresses scheduled` : undefined;
		if (reason) {
			this.omit(url, 'linked_page_budget_exhausted', reason);
			return false;
		}
		// An observed alias can prove a previously budget-rejected link belongs to
		// work already admitted. Its old omission is no longer true.
		for (let i = this.diagnostics.length - 1; i >= 0; i--) {
			const row = this.diagnostics[i]!;
			if (row.url === url && (row.code === 'linked_page_budget_exhausted' || row.code === ROUTE_OMITTED_BY_BUDGET || row.code === ROUTE_OMITTED_BY_TEMPLATE_SAMPLING)) this.diagnostics.splice(i, 1);
		}
		this.routeIdentities.set(this.identity(url), url);
		this.depths.set(url, depth);
		return true;
	}

	private identity(url: string): string {
		return normalizedUrl(scopedRouteKey(url, this.routeScope));
	}

	private omit(url: string, code: DiagnosticCode, reason: string): void {
		if (!this.diagnostics.some(row => row.url === url && row.code === code)) this.diagnostics.push({code, url, reason});
	}

	coverage(): LinkedPageCoverage {
		return {
			limits: this.limits,
			requiredUrls: [ ...this.required ],
			scheduled: this.depths.size,
			diagnostics: this.diagnostics,
			...( this.aliased.size ? { aliasedTo: this.aliasRecords.filter( ( { url } ) => this.aliased.has( documentRequestUrl( url ) ) ) } : {} ),
		};
	}
}
