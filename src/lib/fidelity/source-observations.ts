// src/lib/fidelity/source-observations.ts
//
// Source observations reused across materialization comparisons of one frozen
// capture. The source of such a comparison is the portable website replayed by
// this client, so an unchanged website, client, browser and cell observe the
// same document again.
//
// Rules:
// - The key holds every input that can change the observation. When in doubt,
//   an input belongs in the key: a needless miss costs one render, a wrong hit
//   scores the candidate against a page that no longer exists.
// - An entry that cannot be read, or does not carry its own key and digest, is
//   a miss. A write that fails is "not stored". Neither is ever an error.
// - Only a completed observation is stored. One with an unrevealed entrance, or
//   an image or internal route that timed out, may be a symptom of load, so the next
//   comparison renders it again.
// - Third-party hosts a page embeds are outside the key: their content cannot
//   be hashed. A stored observation keeps what they served when it was taken.
//
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { BrowserContextOptions } from 'playwright';
import type { RuntimeEmojiHooks } from '../../adapters/page-actions.js';
import { packageMetadata } from '../../package-metadata.js';
import { SOURCE_OBSERVATION_SCHEMA } from '../diagnostics/schemas.js';
import { digest } from './reference.js';
import type { LayoutObservation } from './score.js';

/** What a comparison takes from rendering the source of one cell. */
export interface SourceObservation {
	source: LayoutObservation;
	/** `<meta name="viewport">` content of the rendered source; absent when it has none. */
	sourceViewport?: string;
}

/** The inputs of one cell's source render; the rest of the key is the comparison's. */
export interface SourceObservationCell {
	route: string;
	/** Requests to this URL's origin are blocked during replay. */
	sourceUrl: string;
	profile: string;
	state: string;
	viewport: number;
	contextOptions: BrowserContextOptions;
	settleMs: number;
	runtimeEmoji?: RuntimeEmojiHooks;
}

export interface SourceObservations {
	key( cell: SourceObservationCell ): string;
	read( key: string ): SourceObservation | undefined;
	write( key: string, observation: SourceObservation ): void;
	/** Log how many cells were reused, rendered and stored. */
	summarize(): void;
}

/** Stands in for the preview server's origin, whose port differs between runs. */
const LOCAL_ORIGIN = 'http://source-observation.invalid';

/** Digest of every file under a directory: relative paths and bytes, never timestamps. */
function treeDigest( root: string ): string {
	const files = readdirSync( root, { recursive: true, withFileTypes: true } ).flatMap( entry => {
		if ( entry.isDirectory() ) return [];
		const path = join( entry.parentPath, entry.name );
		// The preview server follows links. A linked directory is not walked, so it proves nothing.
		if ( ! statSync( path ).isFile() ) throw new Error( `not a regular file: ${ path }` );
		return [ JSON.stringify( [ relative( root, path ), digest( readFileSync( path ) ) ] ) ];
	} );
	return digest( files.sort().join( '\n' ) );
}

/** The version, plus the code itself: checkouts and unreleased bundles share a version. */
function clientIdentity(): unknown {
	const file = fileURLToPath( import.meta.url );
	return {
		version: packageMetadata()?.version ?? null,
		code: extname( file ) === '.ts' ? treeDigest( resolve( dirname( file ), '../..' ) ) : digest( readFileSync( file ) ),
	};
}

/** Host inputs of text layout and script: a directory can be shared between machines. */
async function hostIdentity(): Promise<unknown> {
	const fonts = await promisify( execFile )( 'fc-list', [], { timeout: 10_000, maxBuffer: 64 * 1024 * 1024 } )
		.then( ( { stdout } ) => digest( stdout.split( '\n' ).sort().join( '\n' ) ), () => null );
	const { LANG, LANGUAGE, LC_ALL } = process.env;
	return { platform: process.platform, arch: process.arch, release: release(), fonts, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: [ LANG ?? null, LANGUAGE ?? null, LC_ALL ?? null ] };
}

/** Whether a later render of the same inputs would observe the same. */
function completed( { source }: SourceObservation ): boolean {
	return ! source.entranceUnrevealed?.length && ! source.images.some( image => image.unread ) && ! source.internalRoutes.some( route => route.outcome === 'timeout' || route.outcome === 'request-error' );
}

/**
 * Open the store for one comparison. Hashes the website once. Undefined when an
 * input cannot be identified: the comparison then renders every source.
 */
export async function openSourceObservations(
	directory: string,
	{ websiteDir, serverUrl, browserVersion, log = () => {} }: { websiteDir: string; serverUrl: string; browserVersion: string; log?: ( message: string ) => void }
): Promise<SourceObservations | undefined> {
	let comparison: unknown;
	try {
		comparison = { client: clientIdentity(), browser: browserVersion, host: await hostIdentity(), website: treeDigest( websiteDir ) };
	} catch ( error ) {
		log( `[compare] source observations not used: ${ String( error ) }` );
		return undefined;
	}
	const root = resolve( directory );
	const pathOf = ( key: string ) => join( root, `${ key }.json` );
	let reused = 0, rendered = 0, stored = 0;
	let writeFailure: string | undefined;
	return {
		key: ( { runtimeEmoji, ...cell } ) => digest( JSON.stringify( { schema: SOURCE_OBSERVATION_SCHEMA, comparison, cell,
			// A consumer-registered platform can supply these hooks, outside the client's version.
			runtimeEmoji: runtimeEmoji ? [ runtimeEmoji.declaration, String( runtimeEmoji.replacementImageUrls ), String( runtimeEmoji.restore ) ] : null } ) ),
		read( key ) {
			rendered++;
			try {
				const entry = JSON.parse( readFileSync( pathOf( key ), 'utf8' ) );
				if ( entry.schema !== SOURCE_OBSERVATION_SCHEMA || entry.key !== key || typeof entry.observation !== 'string' || entry.sha256 !== digest( entry.observation ) ) return undefined;
				const observation = JSON.parse( entry.observation.replaceAll( LOCAL_ORIGIN, serverUrl ) ) as SourceObservation;
				reused++; rendered--;
				return observation;
			} catch { return undefined; }
		},
		write( key, value ) {
			if ( ! completed( value ) ) return;
			const temporary = join( root, `.${ key }.${ randomUUID() }.tmp` );
			try {
				const observation = JSON.stringify( value, ( _name, field: unknown ) => {
					// JSON would turn these into null and the entry would no longer be the observation.
					if ( typeof field === 'number' && ! Number.isFinite( field ) ) throw new Error( 'observation holds a non-finite number' );
					return field;
				} ).replaceAll( serverUrl, LOCAL_ORIGIN );
				mkdirSync( root, { recursive: true } );
				writeFileSync( temporary, `${ JSON.stringify( { schema: SOURCE_OBSERVATION_SCHEMA, key, sha256: digest( observation ), observation } ) }\n`, { flag: 'wx' } );
				renameSync( temporary, pathOf( key ) );
				stored++;
			} catch ( error ) {
				writeFailure ??= String( error );
				try { rmSync( temporary, { force: true } ); } catch { /* The directory is not writable. */ }
			}
		},
		summarize() {
			log( `[compare] source observations: ${ reused } reused, ${ rendered } rendered, ${ stored } stored${ writeFailure ? ` (not stored: ${ writeFailure })` : '' }` );
		},
	};
}
