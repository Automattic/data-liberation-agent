// src/adapters/index.ts
//
// Compatibility surface over the platform registry. The registry remains the
// single source of truth for both adapter resolution and automatic detection.
import '../platform/builtins.js';
import { fallbackPlatform, registeredPlatforms, resolvePlatform } from '../platform/registry.js';
import type { PlatformAdapter } from '../types.js';

/**
 * Resolve a detected platform id to an adapter, with generic-fallback
 * semantics (exact match first, then the registered fallback). Live against
 * the registry, so consumer-registered platforms resolve without core edits.
 *
 * The PlatformAdapter cast preserves this historical import path while the
 * public registry remains the authoritative platform contract.
 */
export function findAdapter(platform: string): PlatformAdapter | null {
  return resolvePlatform(platform) as PlatformAdapter | null;
}

/**
 * The adapter-supplied emoji runtime whose portable declaration a captured
 * website carries (`data-blocks-engine-capture-runtime-emoji`), if any.
 * Core reads the declaration; only the adapter knows which runtime it names.
 */
export function declaredRuntimeEmoji(declaration: string | null | undefined): import('./page-actions.js').RuntimeEmojiHooks | undefined {
  if (!declaration) return undefined;
  for (const platform of [...registeredPlatforms(), fallbackPlatform()]) {
    const runtime = platform?.liberation?.runtimeEmoji;
    if (runtime?.declaration === declaration) return runtime;
  }
  return undefined;
}
