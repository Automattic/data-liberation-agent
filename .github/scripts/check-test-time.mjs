/**
 * Fail when the whole test suite takes longer than its budget.
 *
 * Usage: node check-test-time.mjs <directory of vitest JSON reports>
 *
 * The budget covers every file together, so splitting a file does not help.
 * When a pull request goes over it, make its tests cheaper (AGENTS.md, "Test
 * cost") or raise the number here and say why in the pull request.
 */
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const BUDGET_SECONDS = 11_500;

const directory = process.argv[ 2 ];
const reports = readdirSync( directory, { recursive: true } ).filter( name => name.endsWith( '.json' ) );
if ( ! reports.length ) throw new Error( `No test reports in ${ directory }` );
const files = reports
	.flatMap( name => JSON.parse( readFileSync( join( directory, name ), 'utf8' ) ).testResults )
	.map( file => ( { name: relative( process.cwd(), file.name ), seconds: ( file.endTime - file.startTime ) / 1000 } ) )
	.sort( ( a, b ) => b.seconds - a.seconds );
const total = Math.round( files.reduce( ( sum, file ) => sum + file.seconds, 0 ) );

const summary = [
	`Test time: ${ total } s of ${ BUDGET_SECONDS } s, over ${ files.length } files.`,
	'', '| Slowest files | Seconds |', '| --- | --- |',
	...files.slice( 0, 15 ).map( file => `| ${ file.name } | ${ Math.round( file.seconds ) } |` ),
].join( '\n' );
console.log( summary );
if ( process.env.GITHUB_STEP_SUMMARY ) appendFileSync( process.env.GITHUB_STEP_SUMMARY, `${ summary }\n` );
if ( total > BUDGET_SECONDS ) {
	console.error( `::error::The test suite takes ${ total } s, over its ${ BUDGET_SECONDS } s budget. See "Test cost" in AGENTS.md.` );
	process.exit( 1 );
}
