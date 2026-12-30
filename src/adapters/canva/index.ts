import type { PlatformAdapter } from '../../types.js';
import { discoverDefault } from '../default/discover.js';
import { cleanupRules } from './capture.js';
import { detection } from './detection.js';

export const canvaAdapter: PlatformAdapter = {
	id: 'canva',
	detection,
	discover: discoverDefault,
	liberation: {
		cleanupRules,
		// The codelet only renders in the published page, not as an entry URL.
		contentFrameSelectors: [
			'iframe[title="Code content"][src*="_assets/remote/embed/codelet/"][src$="/index.html"]',
			// Canva's own page elements (order and feedback forms). The published
			// page serves them only inside its own frame, through a one-time token.
			'iframe[src^="_website-element-widget?"]',
			'iframe[src*="/_website-element-widget?"]',
		],
	},
};
