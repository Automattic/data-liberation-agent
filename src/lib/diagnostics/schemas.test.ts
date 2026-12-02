import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SIDECAR_SCHEMAS } from './schemas.js';

const SRC = join( import.meta.dirname, '..', '..' );

function sources( dir: string ): string[] {
	return readdirSync( dir, { withFileTypes: true } ).flatMap( entry => {
		const path = join( dir, entry.name );
		if ( entry.isDirectory() ) return sources( path );
		return path.endsWith( '.ts' ) && ! path.endsWith( '.test.ts' ) ? [ path ] : [];
	} );
}

describe( 'sidecar schema registry', () => {
	it( 'is the only source file that spells a schema version string', () => {
		const literal = /['"`]((?:blocks-engine(?:-capture)?|static-site-importer|data-liberation-agent|source)\/[\w./-]*v\d+)['"`]/g;
		const outside = sources( SRC )
			.filter( file => ! file.endsWith( join( 'diagnostics', 'schemas.ts' ) ) )
			.flatMap( file => [ ...readFileSync( file, 'utf8' ).matchAll( literal ) ].map( match => `${ relative( SRC, file ) }: ${ match[ 1 ] }` ) );
		expect( outside ).toEqual( [] );
	} );

	it( 'registers each version string once', () => {
		expect( new Set( SIDECAR_SCHEMAS ).size ).toBe( SIDECAR_SCHEMAS.length );
	} );
} );
