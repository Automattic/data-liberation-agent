// src/ui/publish.ts
//
// `data-liberation publish <dir> --to <target>`: put a liberated site online.
// Operates on what is already on disk, so a target can change, or a repaired
// copy can ship, without touching the source site again.
//
import { mkdtempSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveLiberatedRun } from '../lib/liberated-run.js';
import {
	findPublishTarget,
	PublishError,
	publishTargetNames,
	type PublishResult,
} from '../lib/publish/index.js';

export interface PublishCliOptions {
	/** A liberated run directory, or the `website/` directory inside it. */
	directory: string;
	target: string;
	token?: string | undefined;
	/** Existing destination space to add a version to, instead of creating a
	 * new one. Targets that do not republish into a space ignore it. */
	space?: string | undefined;
	log?: ( ( message: string ) => void ) | undefined;
}

export async function publishSite( options: PublishCliOptions ): Promise< PublishResult > {
	const target = findPublishTarget( options.target );
	if ( ! target ) {
		throw new PublishError( {
			code: 'unknown_target',
			message: `Unknown publish target "${ options.target }". Available: ${ publishTargetNames().join(
				', '
			) }.`,
		} );
	}
	const { websiteDir: directory } = resolveLiberatedRun( options.directory );
	const staging = target.attribution ? mkdtempSync(join(tmpdir(), 'liberation-publish-')) : undefined;
	try {
		if (staging) {
			cpSync(directory, staging, { recursive: true, dereference: true });
			await target.attribution!({ directory: staging });
		}
		return await target.publish( {
			directory: staging ?? directory,
			token: options.token,
			space: options.space,
			log: options.log,
		} );
	} finally { if (staging) rmSync(staging, { recursive: true, force: true }); }
}
