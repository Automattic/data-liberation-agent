/**
 * A second document of the captured route that a probe may drive freely: the
 * route's own page, and everything captured from it, stay untouched. Each
 * `open()` is a fresh render of the document the route capture loaded, so it
 * also resets whatever the previous drive changed. The page only ever sends
 * read-only requests.
 */
import type { Page, Request } from 'playwright';
import { attributeSourceDocuments } from '../browser-kit/source-traffic.js';
import type { Registered } from '../diagnostics/codes.js';
import { reuseSourceDocument, routeSourceDocuments } from '../source-navigation.js';
import { installResourceReplay, type CapturedResourceStore } from './resource-capture.js';

export type RecordBlockedRequest = (diagnostic: { code: Registered<'interaction_request_blocked'>; reason: string }) => void;

export async function openDisposableProbe(page: Page, options: {
	/** Names the probe in blocked-request diagnostics: "blocked during <label> probing". */
	label: string;
	/** Attribution of the documents it loads (`docs/source-request-attribution.md`). */
	purpose: string;
	record?: RecordBlockedRequest;
	resourceStore?: CapturedResourceStore;
	/** Read-only requests this probe must not send either. */
	withhold?: (request: Request) => boolean;
	onBlocked?: () => void;
}): Promise<{ probe: Page; open: () => Promise<void> }> {
	const probe = await page.context().newPage();
	const recorded = new Set<string>();
	try {
		if (options.resourceStore) await installResourceReplay(probe, options.resourceStore);
		await probe.route('**/*', async route => {
			const request = route.request();
			if (['GET', 'HEAD', 'OPTIONS'].includes(request.method()) && !options.withhold?.(request)) { await route.fallback(); return; }
			options.onBlocked?.();
			const reason = `${request.method()} ${new URL(request.url()).pathname} blocked during ${options.label} probing`;
			if (!recorded.has(reason)) options.record?.({ code: 'interaction_request_blocked', reason });
			recorded.add(reason);
			await route.fulfill({ status: 204, body: '' });
		});
		attributeSourceDocuments(probe, options.purpose, page.url());
		await routeSourceDocuments(probe);
	} catch (error) {
		await probe.close();
		throw error; // failure-class: operational
	}
	return { probe, open: async () => {
		reuseSourceDocument(page, probe);
		await probe.goto(page.url(), { waitUntil: 'load', timeout: 15_000 });
	} };
}
