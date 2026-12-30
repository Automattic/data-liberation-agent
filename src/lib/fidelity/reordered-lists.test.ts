import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import type { ReorderedList } from '../reordered-lists.js';
import { correspondenceMerge } from '../viewport-correspondence.js';
import { checkFidelity } from './check.js';
import { createReferenceCollector } from './reference.js';

const item = ( name: string, color: string, height = 80 ) => `<li style="height:${ height }px;background:${ color }"><h3>${ name }</h3></li>`;
const amber = item( 'Amber', '#fc6' ), birch = item( 'Birch', '#9c9', 120 ), cedar = item( 'Cedar', '#c96' );
const body = ( list: string ) => `<body><main><h1>Popular</h1><ul>${ list }</ul><p>Below the list.</p></main></body>`;
const html = ( content: string ) => `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>${ content }</html>`;

describe( 'lists the export keeps in desktop order', () => {
	it( 'accepts the phone order only where the export recorded it, and no other change to the list', async ({ serve, newContext }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reordered-lists-' ) );
		const { origin } = await serve( ( _request, response ) => { response.writeHead( 200, { 'content-type': 'text/html' } ); response.end( html( body( cedar + amber + birch ) ) ); } );
		const url = `${ origin }/`;
		const page = join( directory, 'website', 'index.html' ), receipt = join( directory, 'capture-receipt.json' );
		mkdirSync( join( directory, 'website' ) );
		const { reorderedLists } = correspondenceMerge( html( body( amber + birch + cedar ) ), html( body( cedar + amber + birch ) ), 767 )!;
		const write = ( list: string, lists?: ReorderedList[] ) => {
			writeFileSync( page, html( body( list ) ) );
			writeFileSync( receipt, JSON.stringify( { source: { url }, websiteRoot: 'website', routes: [ { url, path: 'website/index.html', responsiveVariants: { reorderedLists: lists } } ] } ) );
		};
		const context = await newContext();
		try {
			write( amber + birch + cedar, reorderedLists );
			const collector = createReferenceCollector( directory, url, [ url ] );
			await collector.observe( await context.newPage(), url, 'mobile', [], { isMobile: true, hasTouch: true }, { id: 'mobile', width: 390, height: 844, referenceWidths: [ 390 ] } );
			const compare = async ( list: string, lists?: ReorderedList[], candidateUrl?: string ) => {
				write( list, lists );
				collector.finalize( receipt );
				const report = await checkFidelity( { directory, widths: [ 390 ], ...( candidateUrl ? { candidateUrl } : {} ) } );
				expect( report.pending ).toEqual( [] );
				return report.scores[ 0 ]!;
			};
			const accepted = await compare( amber + birch + cedar, reorderedLists );
			expect( accepted.failures ).toEqual( [] );
			expect( accepted.notes.join() ).toContain( 'kept in desktop order by the export' );

			// An import follows the shipped order; another order is its own mistake.
			const imported = async ( list: string ) => ( await serve( ( _request, response ) => { response.writeHead( 200, { 'content-type': 'text/html' } ); response.end( html( body( list ) ) ); } ) ).origin;
			expect( ( await compare( amber + birch + cedar, reorderedLists, await imported( amber + birch + cedar ) ) ).failures ).toEqual( [] );
			expect( ( await compare( amber + birch + cedar, reorderedLists, await imported( birch + amber + cedar ) ) ).pass ).toBe( false );

			const refused: Record< string, [ string, ReorderedList[] | undefined ] > = {
				'no record': [ amber + birch + cedar, undefined ],
				'recorded for narrower screens': [ amber + birch + cedar, reorderedLists!.map( list => ( { ...list, maxWidth: 389 } ) ) ],
				'missing item': [ amber + birch, reorderedLists ],
				'duplicated item': [ amber + birch + cedar + cedar, reorderedLists ],
				'reworded item': [ amber + birch + item( 'Cedars', '#c96' ), reorderedLists ],
				'recolored item': [ amber + birch + item( 'Cedar', '#36c' ), reorderedLists ],
				'resized item': [ amber + birch + item( 'Cedar', '#c96', 96 ), reorderedLists ],
			};
			for ( const [ change, [ list, lists ] ] of Object.entries( refused ) ) expect( ( await compare( list, lists ) ).pass, change ).toBe( false );
		} finally {
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 180_000 );
} );
