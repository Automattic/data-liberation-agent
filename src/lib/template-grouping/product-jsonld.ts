import type { CheerioAPI } from 'cheerio';

/**
 * A single schema.org Product that identifies the page by its own canonical.
 * Pair neither by script order nor by URL alone. A graph can also contain
 * unrelated entities, which stay in the captured document.
 */
function pageProduct( $: CheerioAPI ) {
	const script = $( 'script[type="application/ld+json"]' );
	if ( script.length !== 1 || ! script.parent().is( 'head' ) || script.is( '[src]' ) ) return;
	const canonical = $( 'link[rel~="canonical"]' );
	if ( canonical.length !== 1 ) return;
	const url = canonical.attr( 'href' );
	if ( ! url || ! /^https?:\/\//i.test( url ) ) return;

	const data = JSON.parse( script.text() );
	if ( ! data || typeof data[ '@context' ] !== 'string' || ! /^https?:\/\/schema\.org\/?$/.test( data[ '@context' ] ) ) return;
	const graph = data[ '@graph' ];
	if ( graph !== undefined && ( ! Array.isArray( graph ) || data[ '@type' ] ) ) return;
	const nodes: Record< string, unknown >[] = graph ?? [ data ];
	if ( nodes.some( node => typeof node?.[ '@type' ] !== 'string' || node[ '@graph' ] ) ) return;
	const products = nodes.filter( node => node[ '@type' ] === 'Product' );
	if ( products.length !== 1 ) return;
	const node = products[ 0 ];
	if ( node.url !== url || ( graph && node[ '@context' ] ) ) return;
	return { script, data, graph, index: nodes.indexOf( node ), node, url };
}

export function transplantProduct( server: CheerioAPI, captured: CheerioAPI, member: CheerioAPI, representativeUrl: string ): boolean {
	try {
		const original = pageProduct( server );
		if ( ! original || original.url !== representativeUrl ) return false;
		const target = pageProduct( captured );
		const source = pageProduct( member );
		if ( ! target || ! source || source.url === original.url ) return false;
		if ( JSON.stringify( target.node ) !== JSON.stringify( original.node ) ) return false;
		if ( Boolean( target.graph ) !== Boolean( source.graph ) || target.data[ '@context' ] !== source.data[ '@context' ] ) return false;

		if ( target.graph ) target.graph[ target.index ] = source.node;
		const json = JSON.stringify( target.graph ? target.data : source.node );
		target.script.text( json.replace( /</g, '\\u003c' ) );
		return true;
	} catch {
		// Malformed or excessively nested JSON is not identity evidence.
		return false;
	}
}
