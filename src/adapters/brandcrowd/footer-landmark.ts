import { load } from 'cheerio';

/**
 * BrandCrowd marks its site footer only with `data-component="page-footer"`
 * on a `<div>` (one per responsive copy). Give those copies a semantic role
 * without reserializing the document or changing their classes or styles.
 */
export function markBrandcrowdFooterLandmark( html: string ): string {
	if ( ! html.includes( 'page-footer' ) ) return html;
	const $ = load( html, { sourceCodeLocationInfo: true } );
	const insertions = new Set< number >();
	for ( const element of $( '[data-component="page-footer"]:not(footer):not([role])' ).toArray() ) {
		const location = element.sourceCodeLocation as { attrs?: Record< string, { endOffset: number } > } | null | undefined;
		const marker = location?.attrs?.[ 'data-component' ];
		if ( marker ) insertions.add( marker.endOffset );
	}
	for ( const offset of [ ...insertions ].sort( ( a, b ) => b - a ) ) {
		html = html.slice( 0, offset ) + ' role="contentinfo"' + html.slice( offset );
	}
	return html;
}
