import type { PlatformAdapter } from '../../types.js';
import { bloggerAcquisition } from './acquisition.js';
import { detection } from './detection.js';
import { discover } from './discover.js';
import { bloggerImageOriginal } from './media.js';
import { rememberLoadedTabs, restoreLoadedTabs } from './overflow-tabs.js';
import { dropLivePhoneRenditionLinks } from './phone-rendition.js';
import { bloggerStructuredContent } from './template-content.js';
import { providerCreditRules } from '../../lib/source-cleanup.js';

export type { BloggerFeedAccounting, BloggerInventory } from './types.js';

export const bloggerAdapter: PlatformAdapter = {
	id: 'blogger',
	detection,
	discover,
	routeScope: sourceUrl => ( {
		origin: new URL( sourceUrl ).origin,
		pathPrefixes: [ '/' ],
		// `m=0` ("View web version") serves the desktop document to every client;
		// `m=1` stays distinct because it is the phone document. Its links are
		// normalized before serialization (phone-rendition.ts).
		ignoredQueryParams: [ 'updated-max', 'updated-min', 'max-results', 'start', 'by-date', 'reverse-paginate', 'm=0' ],
		// Bare /search lists the same post index as the homepage, only with a
		// different page length; Blogger's own "Newer Posts" link there is `/`.
		// `/search?q=` and `/search/label/<label>` stay routes of their own.
		pathAliases: { '/search': '/' },
	} ),
	acquisition: bloggerAcquisition,
	structuredContent: bloggerStructuredContent,
	resolveImageOriginal: bloggerImageOriginal,
	liberation: {
		initScript: async page => { await page.addInitScript( rememberLoadedTabs ); },
		beforeSerialize: async page => {
			await restoreLoadedTabs( page );
			// One tree serves both widths in the copy, so the phone document's
			// links name the same pages as the desktop document's (#1095).
			await dropLivePhoneRenditionLinks( page );
		},
		cleanupRules: [
			// These hosted services require Blogger's runtime; surrounding comments stay.
			{
				id: 'blogger-runtime-frames', category: 'provider-service', selector: 'iframe[src]',
				hosts: ['blogger.com'], pathPrefixes: ['/comment/frame/', '/followers/frame/'],
			},
			{ id: 'blogger-comment-editor', category: 'provider-service', selector: 'a#comment-editor-src' },
			{ id: 'blogger-comment-reply', category: 'provider-service', selector: 'a.comment-reply', evidence: 'A reply link only moves the hosted comment form under its comment.' },
			// Blogger's own widget types, named by the platform in every theme.
			// Each needs a Blogger account, feed or runtime a copy cannot serve.
			{ id: 'blogger-followers', category: 'provider-service', selector: '.widget.Followers', evidence: 'Blogger serves followers from its account runtime.' },
			{ id: 'blogger-follow-by-email', category: 'provider-service', selector: '.widget.FollowByEmail', evidence: 'Blogger email subscriptions ran on the retired FeedBurner service.' },
			{ id: 'blogger-subscribe', category: 'provider-service', selector: '.widget.Subscribe', evidence: 'Blogger subscribe links point at Blogger feeds.' },
			{ id: 'blogger-report-abuse', category: 'provider-service', selector: '.widget.ReportAbuse', evidence: 'Blogger abuse reports file against the Blogger account.' },
			{ id: 'blogger-navbar', category: 'provider-service', selector: '.widget.Navbar', evidence: 'The Blogger navbar is a Blogger account toolbar.' },
			{ id: 'blogger-attribution', category: 'source-attribution', selector: '.widget.Attribution' },
			{ id: 'blogger-adsense', category: 'advertisement', selector: '.widget.AdSense' },
			...providerCreditRules('blogger', ['blogger.com'], 'Blogger'),
		],
	},
};
