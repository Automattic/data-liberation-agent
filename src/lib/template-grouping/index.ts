/**
 * The template-grouping model (#784, #2320). `decisions.ts` holds the decision
 * table and pure functions; `fingerprint.ts` groups routes by server HTML,
 * `deferral.ts` defers verified clusters' members from the browser pass,
 * `transplant.ts` derives a member document, `derivation.ts` runs post-capture
 * derivation, and `fallback.ts` acquires what did not derive over governed HTTP.
 * Capture loads the I/O modules lazily; this barrel is for tests and adapters.
 */
export * from './decisions.js';
export * from './fingerprint.js';
export * from './transplant.js';
export * from './deferral.js';
export * from './fallback.js';
export * from './derivation.js';
