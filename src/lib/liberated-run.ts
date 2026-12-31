// src/lib/liberated-run.ts
//
// Resolves the directory argument shared by `compare`, `publish` and
// `serveCapture`. Only a liberated copy, identified by its capture receipt, is
// accepted, so no verb can act on an unrelated directory.
//
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface LiberatedRun {
	/** Run directory: holds the receipt and its sidecars. */
	runDir: string;
	/** The portable site. */
	websiteDir: string;
	receiptPath: string;
}

/**
 * Accept either the run directory that liberation reports or the website
 * directory inside it.
 */
export function resolveLiberatedRun( directory: string ): LiberatedRun {
	const absolute = resolve( directory );
	if ( ! existsSync( absolute ) || ! statSync( absolute ).isDirectory() ) {
		// failure-class: operational
		throw new Error( `Not a directory: ${ absolute }` );
	}
	const website = join( absolute, 'website' );
	const receipt = join( absolute, 'capture-receipt.json' );
	if ( existsSync( receipt ) && existsSync( website ) ) {
		return { runDir: absolute, websiteDir: website, receiptPath: receipt };
	}
	const parent = dirname( absolute );
	const parentReceipt = join( parent, 'capture-receipt.json' );
	if ( existsSync( parentReceipt ) ) {
		return { runDir: parent, websiteDir: absolute, receiptPath: parentReceipt };
	}
	// failure-class: operational
	throw new Error(
		`Not a liberated site: ${ absolute }. Pass a run directory (capture-receipt.json beside website/) or the website directory inside it.`
	);
}
