/**
 * Startup poses the frozen reference cells observed, kept beside the reference.
 *
 * A captured document learns each width's pose from its cells while its page is
 * open. A cell observed after that (`reobserveUnready`), or kept while a resumed
 * run recaptures its document, has no page to tell. The saved document is bound
 * to its box tree by hash, so export adds these poses to its own staged copy.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as cheerio from 'cheerio';
import { VIEWPORT_ENTRANCE_ATTRIBUTE, viewportEntranceStartupCanvases, withStartupContexts, type EntranceStartupSnapshot } from './viewport-entrances.js';

/** Snapshots by reference viewport width. */
type StartupByWidth = Record<string, EntranceStartupSnapshot>;

const startupPath = ( directory: string, url: string, profile: string ): string =>
	join( directory, 'reference', 'entrance-startup', `${ createHash( 'sha256' ).update( JSON.stringify( [ url, profile ] ) ).digest( 'hex' ).slice( 0, 32 ) }.json` );

function readEntranceStartup( directory: string, url: string, profile: string ): StartupByWidth {
	const path = startupPath( directory, url, profile );
	if ( ! existsSync( path ) ) return {};
	try { return JSON.parse( readFileSync( path, 'utf8' ) ) as StartupByWidth; } catch { return {}; }
}

export function recordEntranceStartup( directory: string, url: string, profile: string, viewport: number, snapshot: EntranceStartupSnapshot ): void {
	const path = startupPath( directory, url, profile );
	mkdirSync( dirname( path ), { recursive: true } );
	writeFileSync( path, JSON.stringify( { ...readEntranceStartup( directory, url, profile ), [ viewport ]: snapshot } ) );
}

/** A capture that starts over keeps no pose from the run it replaces. */
export function clearEntranceStartup( directory: string, url: string, profile: string ): void {
	rmSync( startupPath( directory, url, profile ), { force: true } );
}

/** The captured document with every startup pose its reference cells observed. */
export function withRecordedEntranceStartup( directory: string, url: string, profile: string, html: string ): string {
	if ( ! html.includes( VIEWPORT_ENTRANCE_ATTRIBUTE ) ) return html;
	return withStartupContexts( html, Object.values( readEntranceStartup( directory, url, profile ) ) );
}

/**
 * Whether a ready cell's pose reached neither the saved document nor the record.
 * Each reference width has its own canvas, so a document that plays entrances
 * and knows fewer canvases than it has ready cells is missing one.
 */
export function missesEntranceStartup( directory: string, url: string, profile: string, html: string, readyWidths: readonly number[] ): boolean {
	const recorded = readEntranceStartup( directory, url, profile );
	if ( readyWidths.every( width => recorded[ width ] ) ) return false;
	const canvases = viewportEntranceStartupCanvases( cheerio.load( html ) );
	return canvases !== undefined && canvases < readyWidths.length;
}
