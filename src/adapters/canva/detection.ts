// src/adapters/canva/detection.ts — Canva website export detection signals.
import type { PlatformDetection } from '../../platform/types.js';

export const detection: PlatformDetection = {
	hosts: [ 'my.canva.site' ],
	sourceSignals: [ {
		// Canva's website export names its app in every published document,
		// including sites served from an owner's custom domain.
		pattern: /<meta\b(?=[^>]*\sname\s*=\s*["']app-name["'])(?=[^>]*\scontent\s*=\s*["']export_website["'])[^>]*>/i,
		signal: 'Canva website export app-name',
	} ],
};
