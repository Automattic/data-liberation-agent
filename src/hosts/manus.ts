// src/hosts/manus.ts
//
// Manus publishes sites to `*.manus.space` and custom domains. Its dispatcher
// adds an empty `<manus-content-root>` and a `spaceEditor-<hash>.js` script to
// every page; the script renders Manus's own interface (the "Made with Manus"
// badge, toasts, dialogs) inside that element's open shadow root. The site
// itself renders elsewhere.
//
// The rule names the element alone, without a `shadowSelector` for the badge.
// The script puts the element back whenever it is removed and paints the badge
// into it a moment later, so a rule that waits for the badge finds nothing at
// the moment the element returns. Matching the element itself lets cleanup see
// the re-render and hide it.
import type { Host } from '../platform/host.js';

export const manusHost: Host = {
	id: 'manus',
	detection: {
		sourceSignals: [
			{
				pattern: /<script\b[^>]*\bsrc=["']https:\/\/assets\.manuscdn\.com\/manus-space-dispatcher\/spaceEditor-/i,
				signal: 'Manus dispatcher script served from assets.manuscdn.com/manus-space-dispatcher/',
			},
		],
	},
	residue: [
		{
			selector: 'manus-content-root',
			evidence: 'Manus interface root holding the "Made with Manus" badge, rendered by the dispatcher\'s spaceEditor script',
		},
	],
};
