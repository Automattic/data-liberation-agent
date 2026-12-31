// src/platform/builtins.ts
//
// Registers every built-in platform through the same public registerPlatform
// API third-party consumers use — built-ins get no private path into the
// registry. This module is imported for its side effect wherever the registry
// must be populated (the public package entry, the detection engine, and
// internal adapter resolution).
//
// Adding a built-in platform = create src/adapters/<platform>/ (declaring its
// own detection signals) and add its adapter to the builtins list below.
// No enum, no switch, no separate detection table.
// Before any adapter or stage parses HTML.
import '../lib/bulk-html-text.js';
import type { Platform } from './types.js';
import { registerPlatform } from './registry.js';
import { registerHost } from './host.js';
import { netlifyHost } from '../hosts/netlify.js';
import { boltHost } from '../hosts/bolt.js';
import { manusHost } from '../hosts/manus.js';
import { nextjsAdapter } from '../adapters/nextjs/index.js';
import { atombioAdapter } from '../adapters/atombio/index.js';
import { amebaOwndAdapter } from '../adapters/ameba-ownd/index.js';
import { canvaAdapter } from '../adapters/canva/index.js';
import { carrdAdapter } from '../adapters/carrd/index.js';
import { claudeArtifactAdapter } from '../adapters/claude-artifact/index.js';
import { bloggerAdapter } from '../adapters/blogger/index.js';
import { brandcrowdAdapter } from '../adapters/brandcrowd/index.js';
import { defaultAdapter } from '../adapters/default/index.js';
import { dudaAdapter } from '../adapters/duda/index.js';
import { emdashAdapter } from '../adapters/emdash/index.js';
import { framerAdapter } from '../adapters/framer/index.js';
import { figmaMakeAdapter } from '../adapters/figma-make/index.js';
import { gammaAdapter } from '../adapters/gamma/index.js';
import { googleSitesAdapter } from '../adapters/google-sites/index.js';
import { ghostAdapter } from '../adapters/ghost/index.js';
import { godaddyWmAdapter } from '../adapters/godaddy-wm/index.js';
import { hostingerAdapter } from '../adapters/hostinger/index.js';
import { hubspotAdapter } from '../adapters/hubspot/index.js';
import { mediumAdapter } from '../adapters/medium/index.js';
import { naverBlogAdapter } from '../adapters/naver-blog/index.js';
import { odooAdapter } from '../adapters/odoo/index.js';
import { bigcommerceAdapter } from '../adapters/bigcommerce/index.js';
import { shopifyAdapter } from '../adapters/shopify/index.js';
import { soloistAdapter } from '../adapters/soloist/index.js';
import { squarespaceAdapter } from '../adapters/squarespace/index.js';
import { substackAdapter } from '../adapters/substack/index.js';
import { tildaAdapter } from '../adapters/tilda/index.js';
import { lovableAdapter } from '../adapters/lovable/index.js';
import { webflowAdapter } from '../adapters/webflow/index.js';
import { weeblyAdapter } from '../adapters/weebly/index.js';
import { wixAdapter } from '../adapters/wix/index.js';

// The generic fallback (id 'default') uses the same Platform contract as every
// other entry; it simply declares no detection signals and is selected
// implicitly when detection names nothing.
registerPlatform( defaultAdapter, { fallback: true } );

// Registration order is deterministic and doubles as the cross-platform
// tiebreak order if several platforms' signals ever matched the same response
// (the first matching platform wins). Specific platforms register before
// frameworks whose infrastructure they may share.
const builtins: Platform[] = [
	amebaOwndAdapter,
	atombioAdapter,
	bloggerAdapter,
	brandcrowdAdapter,
	canvaAdapter,
	carrdAdapter,
	claudeArtifactAdapter,
	dudaAdapter,
	emdashAdapter,
	figmaMakeAdapter,
	framerAdapter,
	gammaAdapter,
	ghostAdapter,
	googleSitesAdapter,
	godaddyWmAdapter,
	hostingerAdapter,
	hubspotAdapter,
	lovableAdapter,
	mediumAdapter,
	naverBlogAdapter,
	odooAdapter,
	bigcommerceAdapter,
	shopifyAdapter,
	soloistAdapter,
	squarespaceAdapter,
	substackAdapter,
	tildaAdapter,
	webflowAdapter,
	weeblyAdapter,
	wixAdapter,
	nextjsAdapter,
];

for ( const platform of builtins ) {
	registerPlatform( platform );
}

// Deployment hosts register through the same public API, and are deliberately
// a separate list: a host is not a platform, and detecting one says nothing
// about what built the site.
for ( const host of [ netlifyHost, boltHost, manusHost ] ) {
	registerHost( host );
}
