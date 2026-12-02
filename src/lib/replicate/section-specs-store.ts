// src/lib/replicate/section-specs-store.ts
//
// Persists each route's `extractFull` output under `<outputDir>/sections/` (and
// `sections-mobile/`), written once during the screenshot pass. Export reads it
// into the semantic evidence sidecar and capture reads its image URLs for media
// download.
//
// One self-describing file per source URL, keyed by `slugify(url)`. The file
// records its own `sourceUrl`, so a slug collision between two URLs is a miss
// on read rather than another page's specs. Writes are atomic (tmp + rename).

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { slugify } from '../url/index.js';
import type { SectionSpec } from './section-extract.js';

/**
 * Bump when `SectionSpec`'s shape changes. A file written under an older schema
 * is a miss, so a stale cache never silently degrades the evidence.
 */
// v4: heading capture is full verbatim text at the source heading size, and a
// paragraph that repeats a heading is NO LONGER deduped — the source genuinely
// shows both a subheading and an identical paragraph, so reproducing both is
// faithful. Capture-semantics change → invalidate older caches and re-extract.
// v5: sections now persist `sectionHtml` (capped) for the coverage-gated
// core/html verbatim fallback. Older caches lack it → invalidate + re-extract.
// v6: sections now persist `styledHtml` (capped) — a computed-style-inlined
// snapshot powering the R4b deterministic styled-island floor. Older caches lack
// it → invalidate + re-extract so the floor renders styled, not bare.
// v7: + SectionSpec.selector and a landmarks census (region audit #2)
// v8: + SectionSpec.forms[] capture (recognized source form fields + submit
// label, classified by buildSectionForms) — powers the jetpack/contact-form
// emission. Older caches lack it → invalidate + re-extract.
// v9: SourceLandmark adds aside/complementary roles and optional linkCount.
// v11: section images record an inline data: source as `inlineMediaType` with
// empty URLs instead of its payload (#2244). Older caches can hold megabytes of
// copied base64 → invalidate + re-extract.
// v12: specs no longer persist `sectionHtml`/`styledHtml`, and the file no
// longer carries a landmarks census or capture viewport; nothing read them.
export const SECTION_SPECS_SCHEMA = 12;

interface SectionSpecsFile {
  schema: number;
  sourceUrl: string;
  sections: SectionSpec[];
}

/** Reads/writes per-URL section specs. Each URL maps to its own file. */
export class SectionSpecsStore {
  readonly dir: string;

  private constructor(dir: string) {
    this.dir = dir;
  }

  static load(outputDir: string): SectionSpecsStore {
    return new SectionSpecsStore(join(outputDir, 'sections'));
  }

  static loadMobile(outputDir: string): SectionSpecsStore {
    return new SectionSpecsStore(join(outputDir, 'sections-mobile'));
  }

  /** Absolute path of the spec file for a URL (keyed by slugify(url)). */
  pathFor(sourceUrl: string): string {
    return join(this.dir, `${slugify(sourceUrl)}.json`);
  }

  /**
   * Return the cached specs for a URL, or `null` on any miss: file absent,
   * unreadable/corrupt, written under an older schema, or recorded against a
   * different `sourceUrl` (slug collision).
   */
  get(sourceUrl: string): SectionSpec[] | null {
    const p = this.pathFor(sourceUrl);
    if (!existsSync(p)) return null;
    try {
      const f = JSON.parse(readFileSync(p, 'utf8')) as SectionSpecsFile;
      if (f.schema !== SECTION_SPECS_SCHEMA) return null;
      if (f.sourceUrl !== sourceUrl) return null; // slug collision → not our page
      if (!Array.isArray(f.sections)) return null;
      return f.sections;
    } catch {
      return null; // corrupt — treated as a miss
    }
  }

  /** Persist a URL's specs atomically (tmp + rename). */
  set(sourceUrl: string, sections: SectionSpec[]): void {
    const file: SectionSpecsFile = { schema: SECTION_SPECS_SCHEMA, sourceUrl, sections };
    const p = this.pathFor(sourceUrl);
    mkdirSync(dirname(p), { recursive: true });
    // Unique tmp per write: the capture phase writes concurrently (batched URLs),
    // and two URLs that slugify to the same name would otherwise race a shared
    // `<slug>.json.tmp`. The rename stays atomic; last writer wins the final file
    // (always valid JSON), and the sourceUrl guard in get() sorts out which.
    const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, JSON.stringify(file));
    renameSync(tmp, p);
  }
}
