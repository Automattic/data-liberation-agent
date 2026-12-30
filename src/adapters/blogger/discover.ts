import * as cheerio from 'cheerio';
import { bloggerLabel } from './template-content.js';
import { classifyUrl, resolvePageLink, routeKey, type SitemapDiagnostic } from '../../lib/extraction/sitemap.js';
import type { InventoryUrl } from '../shared.js';
import { extractSiteMetadata } from '../site-metadata.js';
import { extractNavLinks } from '../../lib/html-extract/index.js';
import { discoverDefault } from '../default/discover.js';
import { BLOGGER_FEED_REQUESTED_RESULTS, enumerateBloggerPosts } from './feed.js';
import type { BloggerInventory } from './types.js';
import { safeFetch } from '../../lib/media-fetch/safe-fetch.js';

function addRoutes(urls: InventoryUrl[], additions: readonly string[]): InventoryUrl[] {
	const known = new Set(urls.map((entry) => {
		try {
			return routeKey(entry.url);
		} catch {
			return entry.url;
		}
	}));
	const next = [ ...urls ];
	for (const href of additions) {
		let key: string;
		try {
			key = routeKey(href);
		} catch {
			continue;
		}
		if (known.has(key)) continue;
		known.add(key);
		next.push({ url: href, type: classifyUrl(href) });
	}
	return next;
}

function recount(urls: InventoryUrl[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const entry of urls) counts[entry.type] = (counts[entry.type] ?? 0) + 1;
	return counts;
}

export function bloggerListingLinks(html: string, baseUrl: string): string[] {
	const $ = cheerio.load(html);
	const origin = new URL(baseUrl).origin;
	const urls: string[] = [];
	const seen = new Set<string>();
	$('a[href]').each((_, element) => {
		const href = $(element).attr('href')?.trim();
		if (!href || href.startsWith('#')) return;
		let resolved: URL;
		try {
			resolved = new URL(href, baseUrl);
		} catch {
			return;
		}
		if (resolved.origin !== origin || (resolved.protocol !== 'http:' && resolved.protocol !== 'https:')) return;
		const path = resolved.pathname;
		if (!/^\/search\/label\/[^/]+\/?$/i.test(path) && !/^\/\d{4}(?:\/\d{1,2})?\/?$/.test(path)) return;
		resolved.hash = '';
		resolved.search = '';
		const key = routeKey(resolved.href);
		if (seen.has(key)) return;
		seen.add(key);
		urls.push(resolved.href);
	});
	return urls;
}

const POST_PATH = /^\/\d{4}\/\d{2}\/[^/]+\.html$/;
const PAGER_PAGE_LIMIT = 100;
const PAGER_TIME_LIMIT_MS = 60_000;

/**
 * Posts linked from the post index's older pages. Those pages are not routes
 * (see `routeScope`), so a post only they link must enter the inventory here.
 * An unreadable page, such as an anti-bot redirect, ends the walk with a finding.
 */
async function pagerPosts(html: string, baseUrl: string): Promise<{ posts: string[]; diagnostics: SitemapDiagnostic[] }> {
	const origin = new URL(baseUrl).origin;
	const posts = new Set<string>();
	const visited = new Set<string>();
	const diagnostics: SitemapDiagnostic[] = [];
	const deadline = AbortSignal.timeout(PAGER_TIME_LIMIT_MS);
	for (let pageHtml = html; ;) {
		const $ = cheerio.load(pageHtml);
		const links = $('a[href]').toArray().flatMap(element => {
			const link = resolvePageLink($(element).attr('href')!, baseUrl, origin);
			return link ? [new URL(link)] : [];
		});
		for (const link of links) if (POST_PATH.test(link.pathname)) posts.add(link.origin + link.pathname);
		const older = links.find(link => link.pathname === '/search' && link.searchParams.has('updated-max') &&
			!link.searchParams.has('reverse-paginate') && !link.searchParams.has('q'))?.href;
		if (!older || visited.has(older)) break;
		if (visited.size >= PAGER_PAGE_LIMIT) {
			diagnostics.push({ code: 'fallback_budget_omitted', url: older, reason: `Older Posts pager stopped after ${PAGER_PAGE_LIMIT} pages` });
			break;
		}
		visited.add(older);
		try {
			const response = await safeFetch(older, {
				signal: deadline, timeoutMs: 15_000, maxBytes: 8 * 1024 * 1024,
				authorizeUrl: target => {
					if (new URL(target).origin !== origin) throw new Error('Older Posts page redirected off the blog'); // failure-class: operational
				},
			});
			if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`); // failure-class: operational
			pageHtml = response.body.toString('utf8');
		} catch (error) {
			diagnostics.push({ code: 'fallback_fetch_omitted', url: older, reason: error instanceof Error ? error.message : 'Older Posts page fetch failed' });
			break;
		}
	}
	return { posts: [...posts], diagnostics };
}

async function fetchHomepage(url: string): Promise<string> {
	try {
		const response = await safeFetch(url, {
			timeoutMs: 15_000, maxBytes: 8 * 1024 * 1024,
		});
		if (response.status < 200 || response.status >= 300) return '';
		return response.body.toString('utf8');
	} catch {
		return '';
	}
}

export async function discover(url: string, opts: Record<string, unknown>): Promise<BloggerInventory> {
	const inventory = await discoverDefault(url, opts);
	const normalized = url.includes('://') ? url : `https://${url}`;
	const origin = new URL(normalized).origin;
	const sitemapMissing = inventory.diagnostics?.some((diagnostic) => diagnostic.code === 'sitemap_missing' || diagnostic.code === 'sitemap_absent') ?? false;
	const homepageHtml = typeof opts.entryHtml === 'string' ? opts.entryHtml : await fetchHomepage(normalized);
	let urls = addRoutes(inventory.urls.map(entry => ({ ...entry, type: classifyUrl(entry.url) })), bloggerListingLinks(homepageHtml, normalized));
	const diagnostics = [ ...(inventory.diagnostics ?? []) ];
	const feed = await enumerateBloggerPosts(origin, { sample: !sitemapMissing });
	diagnostics.push(...feed.rejected);
	if (sitemapMissing) urls = addRoutes(urls, feed.posts);
	const known = new Set(urls.map((entry) => {
		try {
			return routeKey(entry.url);
		} catch {
			return entry.url;
		}
	}));
	const absent = feed.posts.filter((post) => {
		try {
			return !known.has(routeKey(post));
		} catch {
			return true;
		}
	});
	if (!sitemapMissing && absent.length > 0) {
		diagnostics.push({
			code: 'feed_posts_not_in_routes',
			url: absent[0],
			reason: `${absent.length} enumerated feed posts are absent from sitemap and homepage discovery; sitemap routes were retained and feed URLs were not merged`,
		});
	}
	// A closed linked-page crawl already followed the pager.
	const linksClosed = diagnostics.some((diagnostic) => diagnostic.code === 'fallback_link_closure');
	if (!linksClosed && (feed.unavailable || absent.length > 0 || (sitemapMissing && !feed.complete))) {
		const pager = await pagerPosts(homepageHtml, normalized);
		urls = addRoutes(urls, pager.posts);
		diagnostics.push(...pager.diagnostics);
	}
	const labelled = urls.map(entry => bloggerLabel(entry.url) === undefined ? entry : { ...entry, type: 'term-archive' as const });
	return {
		...inventory,
		siteUrl: url,
		discoveredAt: new Date().toISOString(),
		siteMeta: {
			...extractSiteMetadata(homepageHtml),
			language: cheerio.load(homepageHtml)('html').attr('lang') || 'en-US',
		},
		navigation: extractNavLinks(homepageHtml, normalized),
		urls: labelled,
		counts: recount(labelled),
		diagnostics,
		feed: {
			requestedMaxResults: BLOGGER_FEED_REQUESTED_RESULTS,
			pageEntryCounts: feed.pageEntryCounts,
			declaredItemsPerPage: feed.declaredItemsPerPage,
			totalResults: feed.totalResults,
			enumeratedPosts: feed.posts.length,
			pagesFetched: feed.pagesFetched,
			routeSource: sitemapMissing ? 'feed-fallback' : 'sitemap',
			enumeration: feed.unavailable ? 'unavailable' : sitemapMissing ? (feed.bounded ? 'bounded' : 'paginated') : 'sampled',
			complete: feed.complete,
			bounded: sitemapMissing ? feed.bounded : false,
			postsAbsentFromRoutes: sitemapMissing ? 0 : absent.length,
		},
	};
}
