/**
 * A script can choose which content to show on a fresh narrow load. A resize
 * sweep cannot see that state: it keeps the wide load's selection. When a
 * narrow load adds a concealment class that resizing did not add, confirm it
 * with the desktop identity on both sides of an authored width boundary.
 * Then carry only that class in CSS, without running the source script.
 */
import { load } from 'cheerio';
import { readLoadVisibility, type LoadVisibilityFact } from './load-visibility-facts.js';
import { createHash } from 'node:crypto';
import { withEvaluateTimeout } from './page-helpers.js';

export interface LoadVisibilityRule {
	path: string;
	id: string;
	classes: string[];
	token: string;
	maxWidth: number;
}

export function loadVisibilityCandidates( wide: readonly LoadVisibilityFact[], narrow: readonly LoadVisibilityFact[] ): Array<Omit<LoadVisibilityRule, 'maxWidth'>> {
	const byPath = new Map( narrow.map( fact => [ fact.path, fact ] ) );
	return wide.flatMap( fact => {
		const other = byPath.get( fact.path );
		if ( !other || fact.hidden || !other.hidden || fact.id !== other.id || !fact.classes.every( token => other.classes.includes( token ) ) ) return [];
		const added = other.classes.filter( token => !fact.classes.includes( token ) );
		return added.length === 1 && /^[a-z_][\w-]*$/i.test( added[0]! ) ? [ { path: fact.path, id: fact.id, classes: fact.classes, token: added[0]! } ] : [];
	} );
}

export function confirmLoadVisibility( candidates: ReturnType<typeof loadVisibilityCandidates>, below: readonly LoadVisibilityFact[], above: readonly LoadVisibilityFact[], maxWidth: number ): LoadVisibilityRule[] {
	const narrow = new Map( below.map( fact => [ fact.path, fact ] ) );
	const wide = new Map( above.map( fact => [ fact.path, fact ] ) );
	const matches = ( rule: Omit<LoadVisibilityRule, 'maxWidth'>, fact: LoadVisibilityFact | undefined, hidden: boolean ) => fact?.id === rule.id && fact.hidden === hidden &&
		fact.classes.length === rule.classes.length + Number( hidden ) && rule.classes.every( token => fact.classes.includes( token ) ) && fact.classes.includes( rule.token ) === hidden;
	return candidates.filter( rule => matches( rule, narrow.get( rule.path ), true ) && matches( rule, wide.get( rule.path ), false ) ).map( rule => ( { ...rule, maxWidth } ) );
}

export const readVisibility = ( page: Parameters<typeof readLoadVisibility>[0] ) => withEvaluateTimeout( readLoadVisibility( page ), 10_000 );

export function projectLoadVisibility( html: string, rules: readonly LoadVisibilityRule[] ): string {
	if ( !rules.length ) return html;
	const $ = load( html );
	const media = new Map<number, string>();
	for ( const { path, id, classes, token, maxWidth } of rules ) {
		const node = $( path );
		if ( node.length !== 1 || ( node.attr( 'id' ) ?? '' ) !== id || node.is( '[hidden]' ) || node.hasClass( token ) || !classes.every( name => node.hasClass( name ) ) ) continue;
		// The probe measured display:none, not all effects of the source token.
		// Carry only the proven concealment and leave the source cascade intact.
		// Use a portable styling class, not the reserved capture-evidence prefix.
		const alias = `liberated-load-hidden-${ createHash( 'sha256' ).update( String( maxWidth ) ).digest( 'hex' ).slice( 0, 12 ) }`;
		node.addClass( alias );
		media.set( maxWidth, `@media (max-width:${ maxWidth }px){.${ alias }{display:none!important}}` );
	}
	if ( !media.size ) return html;
	$( 'head' ).append( $( '<style>' ).text( [...media.values()].join( '\n' ) ) );
	return $.html();
}
