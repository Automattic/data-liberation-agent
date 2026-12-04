import type { PlatformDetection } from '../../platform/types.js';

export const detection: PlatformDetection = {
	hosts: [ 'my.canva.site' ],
	sourceSignals: [ {
		pattern: /<meta\b(?=[^>]*\sname\s*=\s*["']app-name["'])(?=[^>]*\scontent\s*=\s*["']export_website["'])[^>]*>/i,
		signal: 'Canva website export app-name',
	} ],
};
