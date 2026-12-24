// Rearranged-width phase: box-tree widths that a page script denied the live capture.

/** Optional evidence: any failure leaves the sidecars as the live pages gave them. */
export async function observeRearrangedWidths( { outputDir, deadline }: { outputDir: string; deadline?: number } ): Promise< void > {
	const startedAt = Date.now();
	try {
		const { measureRearrangedWidths } = await import( '../screenshot/rearranged-widths.js' );
		const { measured, unmeasured } = await measureRearrangedWidths( { outputDir, deadline } );
		if ( ! measured.length && ! unmeasured.length ) return;
		const reasons = unmeasured.slice( 0, 3 ).map( row => `${ row.path }: ${ row.reason }` ).join( '; ' );
		process.stderr.write( `[box-tree] rearranged widths of ${ measured.length } documents measured offline, ${ unmeasured.length } left unmeasured${ reasons && ` (${ reasons })` }, ${ Date.now() - startedAt }ms\n` );
	} catch ( error ) {
		process.stderr.write( `[box-tree] rearranged widths left unmeasured: ${ error instanceof Error ? error.message : String( error ) }\n` );
	}
}
