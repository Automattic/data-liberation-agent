import { createRequire } from 'node:module';

/**
 * This tool's own package metadata. The path is relative to `src/` and to the
 * committed `dist/` bundles alike, which both sit one level below the package root.
 */
export const packageMetadata = createRequire( import.meta.url )( '../package.json' ) as { name: string; version: string };
