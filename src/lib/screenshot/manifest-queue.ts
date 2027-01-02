import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { deserialize, serialize } from 'node:v8';
import { dirname, join } from 'node:path';
import type { DismissedOverlay } from './page-helpers.js';
import type { InteractionStatesReport } from './interaction-capture.js';
import type { ScrollStatesReport } from './scroll-state-capture.js';
import type { DiagnosticCode, Registered } from '../diagnostics/codes.js';

export interface ManifestEntry {
  source?: 'supplied_file';
	/** Decoded same-document fragments with no live DOM target, by capture profile. */
	sourceDeadFragments?: Record< string, string[] >;
  cleanup?: { policy: import('../source-cleanup.js').CleanupPolicy; reports: import('../source-cleanup.js').CleanupReport[] };
  /** The provider withheld this route behind its login; it was captured as a placeholder (see access-gate.ts). */
  accessGate?: import('../access-gate.js').AccessGateEvidence;
  slug: string;
  desktop?: string;          // path to screenshots/desktop/<slug>.png
  desktopScrolled?: string;  // path to scrolled variant
  mobile?: string;
  mobileScrolled?: string;
  html?: string;
  mobileHtml?: string;
  /** Actual browser identity and artifacts for every acquired document profile. */
  profiles?: Record<string, {
    recipe: import('./capture-profiles.js').CaptureProfile;
    identity?: import('./capture-profiles.js').ReplayBrowserIdentity;
    viewport: { width: number; height: number };
    userAgent?: string;
    browserProfile: { isMobile: boolean; hasTouch: boolean };
    deviceScaleFactor: number;
    html?: string;
    documentUrl?: import('../document-resource-base.js').RenderedDocumentUrl;
    fluid?: ManifestEntry['fluid'];
    /** Load-width geometry this document carries as width-scoped rules. */
    loadGeometry?: ManifestEntry['loadGeometry'];
    nativeViewTimelines?: ManifestEntry['nativeViewTimelines'];
    interactions?: InteractionStatesReport;
    scrollStates?: ScrollStatesReport;
    /** Whether this profile reused the entrypoint's shared-chrome evidence, and why. */
    sharedChrome?: import('./chrome-reuse.js').SharedChromeRouteDecision;
    /** Wall-clock phases of this profile's capture, in order; see phase-ledger.ts. */
    phases?: import('./phase-ledger.js').CapturePhase[];
    /** How each named readiness wait ended (quiet or spent bound); see settleDocument. */
    readiness?: Record<string, import('./phase-ledger.js').ReadinessTally>;
    /** Non-fatal observations about this profile's capture (e.g. `source_load_incomplete`). */
    diagnostics?: ProfileDiagnostic[];
  }>;
  /** Browser URL and effective base per named profile; the manifest key remains the requested route. */
  documents?: Partial<Record<string, import('../document-resource-base.js').RenderedDocumentUrl>>;
  /** path to sections/<slug>.json (captured section specs) when present */
  sections?: string;
  /** Overlays/banners dismissed before this URL was captured (observability). */
  dismissed?: DismissedOverlay[];
  /** User-triggered dialog states captured after baseline page artifacts. */
  interactions?: InteractionStatesReport;
  /** Scroll-position-driven class/style toggles (e.g. a shrinking sticky header). */
  scrollStates?: ScrollStatesReport;
  /** Scripted same-origin link destinations observed per capture profile; export lowers them to anchors. */
  scriptedLinks?: Record<string, import('./scripted-links.js').ScriptedLinkEvidence>;
  /** Public-API native motion evidence, keyed by source capture profile identity. */
  nativeViewTimelines?: Record<string, { path: string; preserved: number; losses: Array<{ target: string; reason: string }>; status?: 'observed' | 'unproven'; failures?: string[] }>;
  /**
   * Evidence blocks a profile lost while its page was still saved (`unit: 'block'`
   * findings without the route URL); export reports them on the route.
   */
  blockLosses?: Array<Omit<import('../capture-export-routes.js').RouteDiagnostic, 'url'> & { code: Registered<'native_timeline_unproven' | 'disclosure_unrestored' | 'interaction_unreplayable' | 'source_hosted_content_frame'>; unit: 'block' | 'page'; profile: string }>;
  /**
   * Outcome of learning the source's sizing across viewport widths: how much
   * runtime-frozen geometry became fluid CSS, and what stayed frozen.
   */
  fluid?: {
    applied: number;
    unmodelled: number;
    breakpoints: number[];
    /** Width below which this document stops adapting; geometry, not device selection. */
    canvasFloor?: number | null;
    byKind: Record<string, number>;
    /** Widths the sweep sampled, ascending; empty when it never resized. */
    sampledWidths?: number[];
    /** Learning threw; the document stayed frozen. Not a capture failure. */
    diagnostic?: string;
  };
  /** Geometry the source writes once at load, carried where a narrower load writes it differently (`load-geometry.ts`). */
  loadGeometry?: import('./load-geometry.js').LoadGeometryEvidence;
  /** Phone-document learning, whose canvas floor does not select the desktop document. */
  fluidMobile?: ManifestEntry['fluid'];
  /**
   * Image slots (and loader-slot skeletons) observed at each width the
   * desktop and phone sweeps visited, keyed by profile; export recovers
   * single-document routes' renditions from them (see image-rendition-facts.ts).
   */
  imageRenditions?: Record<string, import('../observed-image-renditions.js').ObservedImageRendition[]>;
  /** Whether the route's primary (desktop) profile reused the entrypoint's shared-chrome evidence; per profile under `profiles`. */
  sharedChrome?: import('./chrome-reuse.js').SharedChromeRouteDecision;
  /** Reflow-only site: whether this route was captured desktop only or in both profiles, and why. */
  deviceMode?: import('./device-mode.js').RouteDeviceDecision;
  capturedAt: string;
  /**
   * The same-origin route the server redirected this URL to. The URL is an
   * alias of that route and has no artifacts of its own.
   */
  redirectedTo?: string;
  /**
   * The phone identity was sent to this same-site route (a separate mobile
   * site) while desktop rendered this URL's own document. The route keeps its
   * desktop document and has no phone profile, phone document or phone
   * reference cells; a resumed capture does not reload the phone identity.
   */
  phoneSentTo?: string;
  /** Proven off-origin initial-document redirect. Destination path/query are not stored. */
  externalRedirect?: boolean;
  sourceOutcomes?: import('../source-navigation.js').ExternalBoundary[];
  /**
   * The source has no page here for this client: a 404/410 proven before browser
   * capture (an unscheduled same-origin page link, or a route template grouping
   * fetched, #2531), or a 401/403 only this route answers (forbidden-routes.ts).
   */
  sourceAbsentStatus?: 401 | 403 | 404 | 410;
  /** Populated by site-analysis; may be absent */
  metadata?: {
    title?: string;
    metaDescription?: string;
    openGraph?: Record<string, string>;
    jsonLdTypes?: string[];
    htmlBytes?: number;
  };
}

export interface ProfileDiagnostic {
  mobileRedirect?: import('../mobile-redirect.js').MobileRedirect;
  code: DiagnosticCode;
  reason: string;
}

export interface FailureEntry {
  url: string;
  viewport: string;
  /** `deadline`: the per-route deadline abandoned this profile after another profile of the route completed. */
  stage: 'goto' | 'content' | 'screenshot-fullpage' | 'screenshot-scrolled' | 'screenshot-timeout' | 'evaluate' | 'deadline';
  error: string;
  timestamp: string;
  attempt: number;
}

interface ManifestFile {
  version: 1;
  entries: Record<string, ManifestEntry>;
}

/**
 * Serializes concurrent writes to manifest.json, failures.json, and the slug
 * collision map. Uses a single promise chain so operations are ordered.
 * Atomic publication via tmp + rename. The browser pass spools route entries
 * (including interaction documents) and publishes them one at a time, so
 * completed routes do not keep their evidence on the client heap.
 */
export class ManifestQueue {
  private chain: Promise<void> = Promise.resolve();
  private readonly entries = new Map<string, ManifestEntry | number>();
  private spoolDir?: string;
  private nextEntry = 0;
  private failures: FailureEntry[] = [];
  private slugSeen = new Map<string, number>();
  private manifestPath: string;
  private failuresPath: string;

  constructor(manifestPath: string, private readonly spoolEntries = false) {
    this.manifestPath = manifestPath;
    this.failuresPath = join(dirname(manifestPath), 'failures.json');
  }

  async init(): Promise<void> {
    mkdirSync(dirname(this.manifestPath), { recursive: true });
    let saved: ManifestFile | undefined;
    if (existsSync(this.manifestPath)) {
      try {
        saved = JSON.parse(readFileSync(this.manifestPath, 'utf8')) as ManifestFile;
      } catch { /* corrupt — start fresh */ }
    }
    if (saved?.version === 1 && saved.entries) {
      for (const [url, entry] of Object.entries(saved.entries)) {
        const base = entry.slug.replace(/-\d+$/, '');
        this.slugSeen.set(base, (this.slugSeen.get(base) ?? 0) + 1);
        // The published manifest is already on disk; move resumed entries to
        // the same per-route store used by fresh captures.
        this.storeEntry(url, entry);
      }
    }
    if (existsSync(this.failuresPath)) {
      try {
        this.failures = JSON.parse(readFileSync(this.failuresPath, 'utf8')) as FailureEntry[];
      } catch { this.failures = []; }
    }
  }

  updateEntry(url: string, entry: ManifestEntry): Promise<void> {
    const p = this.chain.then(() => {
      const prior = this.getEntry(url);
      this.storeEntry(url, { ...prior, ...entry });
    });
    this.chain = p;
    return p;
  }

  /** Forget a stored route that is no longer one. */
  removeEntry(url: string): Promise<void> {
    const p = this.chain.then(() => {
      const stored = this.entries.get(url);
      if (typeof stored === 'number') rmSync(this.entryPath(stored));
      this.entries.delete(url);
    });
    this.chain = p;
    return p;
  }

  recordFailure(f: FailureEntry): Promise<void> {
    const p = this.chain.then(() => {
      this.failures.push(f);
    });
    this.chain = p;
    return p;
  }

  /** Forget a route's failures: a later attempt replaces them. */
  dropFailures(url: string): Promise<void> {
    const p = this.chain.then(() => {
      this.failures = this.failures.filter((failure) => failure.url !== url);
    });
    this.chain = p;
    return p;
  }

  /** Lookup an existing entry by URL (used to reuse slug on resume). */
  getEntry(url: string): ManifestEntry | undefined {
    const stored = this.entries.get(url);
    return typeof stored === 'number' ? deserialize(readFileSync(this.entryPath(stored))) as ManifestEntry : stored;
  }

  /** URLs with a manifest entry. */
  urls(): string[] {
    return [...this.entries.keys()];
  }

  private entryPath(id: number): string {
    return join(this.spoolDir!, String(id));
  }

  private storeEntry(url: string, entry: ManifestEntry): void {
    if (!this.spoolEntries) {
      this.entries.set(url, entry);
      return;
    }
    this.spoolDir ??= mkdtempSync(join(dirname(this.manifestPath), '.manifest-entries-'));
    const id = (this.entries.get(url) as number | undefined) ?? this.nextEntry++;
    // Keep undefined properties until publication: they clear older fields
    // during a merge and retain their property order if populated later.
    this._writeAtomic(this.entryPath(id), serialize(entry));
    this.entries.set(url, id);
  }

  /** Release the browser pass's private spool after its last manifest lookup. */
  dispose(): void {
    if (this.spoolDir) rmSync(this.spoolDir, { recursive: true, force: true });
    this.spoolDir = undefined;
    this.entries.clear();
  }

  /** Claim a slug through the serialization chain. */
  claimSlug(base: string): Promise<string> {
    let result: string = base;
    const p = this.chain.then(() => {
      const existing = this.slugSeen.get(base);
      if (existing === undefined) {
        this.slugSeen.set(base, 1);
        result = base;
      } else {
        const next = existing + 1;
        this.slugSeen.set(base, next);
        result = `${base}-${next}`;
      }
    });
    this.chain = p;
    return p.then(() => result);
  }

  /** Force all queued ops through, then write atomically. */
  async flush(): Promise<void> {
    await this.chain;
    if (this.spoolEntries) this.publishSpooledEntries();
    else this._writeAtomic(this.manifestPath, JSON.stringify({ version: 1, entries: Object.fromEntries(this.entries) }, null, 2));
    if (this.failures.length > 0) {
      this._writeAtomic(this.failuresPath, JSON.stringify(this.failures, null, 2));
    }
  }

  private publishSpooledEntries(): void {
    const tmp = this.manifestPath + '.tmp';
    const fd = openSync(tmp, 'w');
    try {
      writeFileSync(fd, '{\n  "version": 1,\n  "entries": {');
      let separator = '\n';
      for (const url of this.entries.keys()) {
        const json = JSON.stringify(this.getEntry(url), null, 2).replace(/\n/g, '\n    ');
        writeFileSync(fd, `${separator}    ${JSON.stringify(url)}: ${json}`);
        separator = ',\n';
      }
      writeFileSync(fd, this.entries.size ? '\n  }\n}' : '}\n}');
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.manifestPath);
  }

  /** Wipe failures on --force. */
  resetFailures(): Promise<void> {
    const p = this.chain.then(() => {
      this.failures = [];
    });
    this.chain = p;
    return p;
  }

  private _writeAtomic(path: string, content: string | Buffer): void {
    const tmp = path + '.tmp';
    writeFileSync(tmp, content);
    renameSync(tmp, path);
  }
}
