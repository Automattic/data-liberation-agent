import type { PlatformAdapter } from '../../types.js';
import { discoverDefault } from '../default/discover.js';
import { CLAUDE_FRAME_HOST, claudeArtifactEntry, isClaudeFrameSiteUrl } from './entry.js';

/** Claude's frame runtime, injected at the top of every artifact document between these markers. */
const FRAME_RUNTIME = /<!--\s*frame-runtime\s*-->[\s\S]*?<!--\s*\/frame-runtime\s*-->/g;

/** Remove the viewer's frame runtime (its preamble and ~40 KB bootstrap script) from a serialized document. */
export function withoutFrameRuntime( html: string ): string {
	return html.replace( FRAME_RUNTIME, '' );
}

// A Claude artifact share link resolves to the artifact's own frame origin,
// where each published version is a plain static site under `/_f/<version>/`
// with relative links, so generic discovery and capture apply inside it. The
// frame origin redirects top-level document navigations (`Sec-Fetch-Dest:
// document`) back to claude.ai's viewer and serves the document to its iframe,
// so source navigations request it the way the viewer's iframe does.
export const claudeArtifactAdapter: PlatformAdapter = {
	id: 'claude-artifact',
	detection: { urlPatterns: [ CLAUDE_FRAME_HOST ] },
	entry: claudeArtifactEntry,
	routeScope: ( sourceUrl ) => {
		const url = new URL( sourceUrl );
		const version = isClaudeFrameSiteUrl( url ) ? url.pathname.split( '/' )[ 2 ] : undefined;
		// failure-class: integrity
		if ( ! version ) throw new Error( 'A Claude artifact frame URL must name its published version (/_f/<version>/); import the artifact share link instead.' );
		return { origin: url.origin, pathPrefixes: [ `/_f/${ version }` ], ignoredQueryParams: [ '__frame_v', '__frame_reload' ] };
	},
	runtimePaths: [ '/_warmup', '/_runtime' ],
	navigationRequestHeaders: ( url ) => ( url.protocol === 'https:' && CLAUDE_FRAME_HOST.test( url.hostname ) ? { 'sec-fetch-dest': 'iframe' } : undefined ),
	discover: discoverDefault,
	liberation: {
		canonicalizeHtml: withoutFrameRuntime,
	},
};
