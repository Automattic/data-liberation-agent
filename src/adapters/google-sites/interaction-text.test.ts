import { describe, expect, it } from 'vitest';
import { canonicalizeGoogleSitesHtml } from './index.js';
import { wireCapturedRouteNavigation } from '../../lib/static-dialogs.js';
import { canonicalizeInteractionReport } from '../../lib/screenshot/canonicalize-interaction-report.js';
import type { CapturedRouteNavigation } from '../../lib/screenshot/interaction-capture.js';

describe( 'Google Sites interaction evidence', () => {
	it( 'keeps selectors, labels and URLs as written, so a button group with "&" in a label is still wired', () => {
		const route: CapturedRouteNavigation = {
			selector: 'body > header > nav > button:nth-of-type(2)',
			label: 'Work & Play',
			siblings: [ 'Home', 'Work & Play' ],
			url: 'https://example.test/work/?a=1&b=2',
		};
		const report = canonicalizeInteractionReport( { routeNavigation: [ route ] }, canonicalizeGoogleSitesHtml );
		expect( report.routeNavigation ).toEqual( [ route ] );
		const html = wireCapturedRouteNavigation( '<header><nav><button>Home</button><button>Work &amp; Play</button></nav></header>', report.routeNavigation );
		expect( html ).toContain( '<a href="https://example.test/work/?a=1&amp;b=2">Work &amp; Play</a>' );
	} );
} );
