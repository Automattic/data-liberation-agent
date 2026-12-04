import type { PlatformAdapter } from '../../types.js';
import { discoverDefault } from '../default/discover.js';
import { detection } from './detection.js';

export const canvaAdapter: PlatformAdapter = {
	id: 'canva',
	detection,
	discover: discoverDefault,
	liberation: {
		// The codelet only renders in the published page, not as an entry URL.
		contentFrameSelectors: [ 'iframe[title="Code content"][src*="_assets/remote/embed/codelet/"][src$="/index.html"]' ],
	},
};
