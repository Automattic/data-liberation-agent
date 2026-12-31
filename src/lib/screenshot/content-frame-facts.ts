// src/lib/screenshot/content-frame-facts.ts
//
// Facts for `content-frame-decisions.ts`: each direct child frame's loaded
// document URL (Playwright's frame tree, which follows redirects and crosses
// origins where an in-page read cannot) plus its element's resolved `src`,
// stamped node id, document-coordinate box and visibility. Read-only.

import type { Page } from 'playwright';
import { orElse } from '../failure-class.js';
import { NODE_ID_ATTRIBUTE } from './box-tree.js';
import type { ContentFrameFact } from './content-frame-decisions.js';

/** Most child frames read per document. */
const MAX_FRAMES = 32;

export async function collectContentFrameFacts( page: Page ): Promise< ContentFrameFact[] > {
	const facts: ContentFrameFact[] = [];
	for ( const frame of page.mainFrame().childFrames().slice( 0, MAX_FRAMES ) ) {
		if ( frame.isDetached() ) continue;
		const element = await frame.frameElement().catch( orElse( undefined ) );
		if ( ! element ) continue;
		try {
			const box = await element.evaluate( ( node: Element, attribute ) => {
				const rect = node.getBoundingClientRect();
				const style = getComputedStyle( node );
				const src = node instanceof HTMLIFrameElement || node instanceof HTMLFrameElement ? node.src : '';
				return {
					src,
					nodeId: node.getAttribute( attribute ) ?? undefined,
					rect: { x: rect.left + scrollX, y: rect.top + scrollY, width: rect.width, height: rect.height },
					visible: style.visibility !== 'hidden' && style.display !== 'none' && Number( style.opacity ) > 0,
				};
			}, NODE_ID_ATTRIBUTE );
			facts.push( { documentUrl: frame.url(), ...box, src: box.src || undefined } );
		} catch {
			// A frame detached mid-read contributes no fact.
		} finally {
			await element.dispose();
		}
	}
	return facts;
}
