import type { PlatformAdapter } from '../../types.js';
import { discoverDefault } from '../default/discover.js';
import { providerCreditRules } from '../../lib/source-cleanup.js';
import { detection } from './detection.js';
import { prepareTildaLinks } from './links.js';

export const tildaAdapter: PlatformAdapter = {
	id: 'tilda',
	detection,
	discover: discoverDefault,
	liberation: {
		cleanupRules: [
			// Tilda appends this label after `#allrecords` on every page of a
			// free-plan project ("This site was made on Tilda"); it is not owner
			// content. When the label is gone but the "Don't remove this line"
			// comment remains, tilda-scripts re-inserts it on ready without the
			// `#tildacopy` id, so match the class as well.
			{ id: 'tilda-label', category: 'source-attribution', selector: '#tildacopy,.t-tildalabel' },
			...providerCreditRules( 'tilda', [ 'tilda.cc' ], 'Tilda' ),
		],
		prepare: prepareTildaLinks,
	},
};
