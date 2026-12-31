/**
 * A site served from a folder of another site, such as a draft an agency
 * hosts under its own domain, owns only that folder. The origin says so when
 * its robots.txt keeps crawlers out of the folder: the folder is not part of
 * the origin's public site, so the origin's sitemap and pages belong to
 * someone else. An ordinary subpath entry (a docs page, a blog post) keeps
 * whole-origin scope.
 */
import type { SiteRouteScope } from '../../platform/types.js';
import type { DiagnosticCode } from '../diagnostics/codes.js';
import { safeFetch } from '../media-fetch/safe-fetch.js';
import type { SourceRequestGovernors } from '../source-request-governor.js';

export async function folderEntryRouteScope(
	sourceUrl: string,
	governors: SourceRequestGovernors | null,
	diagnostics: Array< { code: DiagnosticCode; url: string; reason: string } >,
): Promise< SiteRouteScope | undefined > {
	const entry = new URL( sourceUrl );
	const folder = entry.pathname.slice( 0, entry.pathname.lastIndexOf( '/' ) );
	if ( ! folder ) return undefined;
	let robots: string;
	try {
		const response = await safeFetch( new URL( '/robots.txt', entry.origin ).href, { governors, timeoutMs: 10_000, maxBytes: 512 * 1024 } );
		if ( response.status < 200 || response.status >= 300 ) return undefined;
		robots = response.body.toString( 'utf8' );
	} catch {
		// No robots.txt evidence: keep whole-origin scope.
		return undefined;
	}
	const rule = disallowingRule( robots, `${ folder }/` );
	if ( ! rule ) return undefined;
	diagnostics.push( {
		code: 'route_scope_folder_entry', url: sourceUrl,
		reason: `Entry folder ${ folder }/ is outside the origin's public site (robots.txt Disallow: ${ rule }); routes outside the folder stay external links`,
	} );
	return { origin: entry.origin, pathPrefixes: [ folder ] };
}

/**
 * The `User-agent: *` Disallow rule that covers `path`, unless a longer Allow
 * rule reopens it. `Disallow: /` closes the whole origin and says nothing
 * about one folder, so it never scopes an entry.
 */
export function disallowingRule( robots: string, path: string ): string | undefined {
	const rules: Array< { allow: boolean; prefix: string } > = [];
	let agents: string[] = [];
	let inRules = false;
	for ( const line of robots.split( /\r?\n/ ) ) {
		const match = /^\s*([a-z-]+)\s*:\s*(.*?)\s*$/i.exec( line.replace( /#.*/, '' ) );
		if ( ! match ) continue;
		const field = match[ 1 ].toLowerCase();
		if ( field === 'user-agent' ) {
			if ( inRules ) agents = [];
			inRules = false;
			agents.push( match[ 2 ] );
		} else if ( field === 'allow' || field === 'disallow' ) {
			inRules = true;
			if ( agents.includes( '*' ) && match[ 2 ] ) rules.push( { allow: field === 'allow', prefix: match[ 2 ] } );
		}
	}
	const longest = ( allow: boolean ) => rules
		.filter( rule => rule.allow === allow && ! /[*$]/.test( rule.prefix ) && path.startsWith( rule.prefix ) )
		.reduce< string | undefined >( ( best, rule ) => ! best || rule.prefix.length > best.length ? rule.prefix : best, undefined );
	const disallow = longest( false );
	if ( ! disallow || disallow === '/' ) return undefined;
	const allow = longest( true );
	return allow && allow.length >= disallow.length ? undefined : disallow;
}
