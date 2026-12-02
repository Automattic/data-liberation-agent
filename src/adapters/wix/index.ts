import type { PlatformAdapter } from '../../types.js';
import { capture } from './capture.js';
import { detection } from './detection.js';
import { discover } from './discover.js';
import { readWixEngagementStats } from './engagement.js';
import { inspection } from './inspection.js';
import { templateStyleNormalization } from './template-styles.js';

// Re-export shared types so existing consumers still work
export type { InventoryUrl } from '../shared.js';
export type { NavLink } from '../../lib/html-extract/index.js';

export type { WixAdapterOpts, Inventory, CapturedApiCall, PageMeta, PageData } from './types.js';
export { isExecutionContextDestroyed, ROUTE_PIN_INIT_SCRIPT } from './runtime.js';
export { extractGalleryFromHtml } from './gallery.js';

export { wixMediaVariant } from './capture.js';

export const wixAdapter: PlatformAdapter = {
	id: 'wix', detection, discover, liberation: capture, templateStyleNormalization, inspection, engagementStats: readWixEngagementStats,
	// The site's focus manager adds `no-outline` to the server's bare <body>
	// and drops it after keyboard use, which capture probes trigger.
	runtimeStateClasses: [ /^no-outline$/ ],
};
