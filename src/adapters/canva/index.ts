import type { PlatformAdapter } from '../../types.js';
import { discoverDefault } from '../default/discover.js';
import { cleanupRules } from './capture.js';
import { detection } from './detection.js';

export const canvaAdapter: PlatformAdapter = {
	id: 'canva',
	detection,
	discover: discoverDefault,
	liberation: { cleanupRules },
};
