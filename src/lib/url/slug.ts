// ---------------------------------------------------------------------------
// Shared slugify — used by all adapters
// ---------------------------------------------------------------------------

export function slugify(url: string): string {
  try {
    return new URL(url).pathname.replace(/^\//, '').replace(/\//g, '--') || 'homepage';
  } catch {
    return 'homepage';
  }
}

/** Claim a slug, appending `-2`, `-3`, … on collision. Mutates `seen`. */
export function claimSlug(base: string, seen: Map<string, number>): string {
  const existing = seen.get(base);
  if (existing === undefined) {
    seen.set(base, 1);
    return base;
  }
  const next = existing + 1;
  seen.set(base, next);
  return `${base}-${next}`;
}
