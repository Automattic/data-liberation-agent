import { createRequire } from 'node:module';

/**
 * This tool's own package name and version, read when first asked for. The path
 * is relative to `src/` and to the committed `dist/` bundles alike, which both
 * sit one level below the package root. A bundle copied away from the package
 * (the browserless capture engine) has no package.json, so this returns
 * undefined there rather than failing at import. The version is not inlined
 * into `dist/`: the release bumps it after the bundles are committed.
 */
export function packageMetadata(): { name: string; version: string } | undefined {
	try {
		return createRequire( import.meta.url )( '../package.json' ) as { name: string; version: string };
	} catch ( error ) {
		if ( ( error as NodeJS.ErrnoException ).code === 'MODULE_NOT_FOUND' ) return undefined;
		throw error;
	}
}
