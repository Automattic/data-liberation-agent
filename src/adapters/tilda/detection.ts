// src/adapters/tilda/detection.ts — Tilda's own detection signals.
import type { PlatformDetection } from '../../platform/types.js';

export const detection: PlatformDetection = {
	// Free and unpublished-domain projects are served from `<name>.tilda.ws`.
	hosts: [ 'tilda.ws' ],
	httpSignals: [
		{ header: 'x-tilda-server', signal: 'x-tilda-server header (Tilda hosting)' },
	],
	sourceSignals: [
		{ pattern: /data-tilda-project-id=["']\d+["']/i, signal: 'data-tilda-project-id attribute in page source' },
		{ pattern: /\/\/static\.tildacdn\.[a-z]+\//i, signal: 'static.tildacdn assets in page source' },
	],
};
