import { createHash } from 'node:crypto';
import postcss, { CssSyntaxError, type Rule } from 'postcss';
import selectorParser from 'postcss-selector-parser';
import { rewriteCssUrlReferences } from './css-url-escapes.js';

export interface ScopeOpts {
  /** Wrapper selector to scope everything under, e.g. `body.lib-carry-site`. */
  scope: string;
  /** Classes carried by the scoped root (for example, source body classes). */
  rootClasses?: readonly string[];
  /** Surrogate html/body selectors for an embedded document inside the scope. */
  documentRoots?: { html: string; body: string };
  /** Stable short id (used later for @keyframes namespacing). */
  scopeId?: string;
  /** Rewrite url(...) targets; return null to leave unchanged. */
  rewriteUrl?: (url: string) => string | null;
}

const ROOTISH = new Set(['html', 'body', ':root']);
const ROOT_ANCHOR = new Set(['html', ':root']);

function errorOffset(css: string, line: number, column: number): number {
  let offset = 0;
  for (let currentLine = 1; currentLine < line; currentLine++) {
    offset = css.indexOf('\n', offset) + 1;
    if (offset === 0) return -1;
  }
  return offset + column - 1;
}

/** Receives the reason an author stylesheet could not be parsed and was left unprojected. */
export type UnparseableStylesheetSink = (reason: string) => void;

/**
 * The reason `error` is a stylesheet syntax error that `parseCss` could not
 * recover, or undefined for any other error (which callers must re-throw).
 */
export function unparseableStylesheetReason(error: unknown): string | undefined {
  if (!(error instanceof CssSyntaxError)) return undefined;
  return `${error.reason}${error.line === undefined ? '' : ` at line ${error.line}`}`;
}

/**
 * Run one stylesheet projection. A stylesheet that cannot be parsed is reported
 * to `onUnparseable` and left unprojected (undefined); any other error, or an
 * unparseable stylesheet with no sink to report it to, is re-thrown.
 */
export function projectStylesheet<T>(project: () => T, onUnparseable?: UnparseableStylesheetSink): T | undefined {
  try {
    return project();
  } catch (error) {
    const reason = unparseableStylesheetReason(error);
    if (reason === undefined || !onUnparseable) throw error;
    onUnparseable(reason);
    return undefined;
  }
}

/**
 * The start and length of a custom property declaration with whitespace inside
 * its name (`--alpha -bg:1`) that holds `offset`. Browsers drop only that
 * declaration. Values that could hide a `;` in a string or function don't match.
 */
function spacedCustomProperty(css: string, offset: number): [number, number] | undefined {
  const before = css.slice(0, offset);
  // Outside a block, `;` does not end an invalid statement.
  if (before.lastIndexOf('{') <= before.lastIndexOf('}')) return undefined;
  const start = Math.max(before.lastIndexOf(';'), before.lastIndexOf('{')) + 1;
  const declaration = /^\s*--[\w-]+\s+[\w-][\w\s-]*:[^;{}"'()\\]*(?:;|(?=\}))/.exec(css.slice(start));
  return declaration && start + declaration[0].length > offset ? [start, declaration[0].length] : undefined;
}

/** Parse captured CSS, recovering only proven browser-ignored fragments. */
export function parseCss(css: string) {
  let recovered = css;
  for (;;) {
    try {
      return postcss.parse(recovered);
    } catch (error) {
      if (!(error instanceof CssSyntaxError)) throw error;
      if (error.line === undefined || error.column === undefined) throw error;
      const offset = errorOffset(recovered, error.line, error.column);
      if (offset < 0) throw error;
      let start = offset;
      let length: number;
      const property = spacedCustomProperty(recovered, offset);
      if (property) {
        [start, length] = property;
      } else if (/^Unknown word [)\]]$/.test(error.reason) && /[)\]]/.test(recovered[offset])) {
        length = 1;
      } else if (/^Unknown word !important$/i.test(error.reason)
        && /[;{]\s*$/.test(recovered.slice(0, offset))
        && /^!important\s*(?=[;}])/i.test(recovered.slice(offset))) {
        // A priority token after a declaration boundary is not a declaration.
        // Browsers discard this orphan but keep adjacent valid declarations.
        // Require the whole fragment: never strip a declaration's valid priority.
        length = '!important'.length;
      } else {
        throw error;
      }
      recovered = recovered.slice(0, start) + recovered.slice(start + length);
    }
  }
}

/**
 * Serialize `value` as a CSS identifier (the `x` in `#x`), escaping it the way
 * the source would have to, e.g. `9d047ce9` becomes `\39 d047ce9`.
 * postcss-selector-parser keeps an id's escaped source spelling in
 * `raws.value`, so an alias for a renamed id is serialized from its new value.
 */
export function cssIdentifier(value: string): string {
  const node = selectorParser.className({ value: '' });
  node.value = value;
  return node.toString().slice(1);
}

/**
 * Parse a rule's selector list, or undefined when it is invalid. Browsers drop
 * a rule whose selector list is invalid, so a projection leaves that rule as
 * authored: it stays inert exactly as it is on the source.
 */
export function parseSelectorList(selector: string): selectorParser.Root | undefined {
  try {
    return selectorParser().astSync(selector);
  } catch {
    return undefined;
  }
}

const isTag = (node: selectorParser.Node | undefined, name: string) => node?.type === 'tag' && node.value.toLowerCase() === name;
const isRootPseudo = (node: selectorParser.Node) => node.type === 'pseudo' && node.value.toLowerCase() === ':root';

/**
 * Scope a selector whose first compound is the root element, unless that is the
 * bare `html` or `:root` scopeSelector() folds itself. Both roots of
 * `html body .x` stand around the scope, so together they become it. Authors
 * name both to outweigh other rules, so the two keep their weight; `lib-root`
 * is a name no element has. What a selector asks of the root element
 * (`html.js`, `:root:not([lang])`) stays in front: the export keeps that
 * element and its classes, and the scope has neither.
 */
function scopeRoots(sel: selectorParser.Selector, whereScope: string): boolean {
  const end = sel.nodes.findIndex((node) => node.type === 'combinator');
  const compound = end < 0 ? [...sel.nodes] : sel.nodes.slice(0, end);
  if (!isTag(compound[0], 'html') && !(compound[0] && isRootPseudo(compound[0]))) return false;
  const combinator = end < 0 ? '' : sel.at(end).toString().trim();
  const body = end > 0 && ['', '>'].includes(combinator) && isTag(sel.at(end + 1), 'body') ? sel.at(end + 1) : undefined;
  if (compound.length === 1 && !body) return false;
  // Nothing may follow a pseudo-element (`html::-webkit-scrollbar`), and one
  // invalid selector costs the whole rule.
  if (compound.some(selectorParser.isPseudoElement)) return false;

  const text = (value: string) => selectorParser.string({ value });
  const weight = (node: selectorParser.Node) => `:not(${node.type === 'pseudo' ? '.' : ''}lib-root)`;
  const asks = compound.some((node) => !isTag(node, 'html') && !isRootPseudo(node));
  // Without a `body` a child or sibling of the root element is nothing in the
  // page: the same combinator before the scope keeps the rule without effect.
  const lead = asks ? (!body && combinator) || ' ' : '';
  const scope = text(`${lead}${whereScope}${asks ? '' : compound.map(weight).join('')}${body ? weight(body) : ''}`);
  if (body) {
    sel.at(end).remove();
    body.replaceWith(scope);
  } else {
    sel.insertAfter(compound[compound.length - 1]!, scope);
  }
  if (!asks) for (const node of compound) node.remove();
  return true;
}

function scopeSelector(selector: string, scope: string, rootClasses: ReadonlySet<string>, documentRoots?: ScopeOpts['documentRoots']): string | undefined {
  // Wrap the scope in :where() so it contributes ZERO specificity. The carried
  // source CSS then keeps its ORIGINAL internal cascade exactly — critical because
  // the same reset/component rules are emitted in both the site sheet (scope
  // `body.lib-carry-site`) and the per-page sheet (scope `body.lib-carry-site.lib-carry-page-<slug>`).
  // A plain prefix makes a page-scoped element reset (`…page-<slug> section`, 2
  // classes + 2 elements) outrank a site-scoped component rule (`…site .comp`, 2
  // classes + 1 element), so the reset wrongly zeroes chrome padding/margins. With
  // :where() the wrapper adds nothing, so component classes beat element resets just
  // like on the source.
  const whereScope = `:where(${scope})`;
  const scoped = selectorParser((selectors) => {
    selectors.each((sel) => {
      if (documentRoots) {
        sel.walk(node => {
          const root = node.type === 'tag' && node.value.toLowerCase() === 'body' ? documentRoots.body
            : (node.type === 'tag' && node.value.toLowerCase() === 'html') || (node.type === 'pseudo' && node.value === ':root') ? documentRoots.html
              : undefined;
          if (root) node.replaceWith(selectorParser.string({ value: `:where(${root})` }));
        });
      }
      if (!documentRoots && scopeRoots(sel, whereScope)) return;
      const first = sel.first;
      if (
        first &&
        (first.type === 'tag' || first.type === 'pseudo') &&
        ROOTISH.has(first.toString().toLowerCase())
      ) {
        first.replaceWith(selectorParser.string({ value: whereScope }));
        return;
      }
      // A wrapper may carry the source body classes itself. In that case a
      // selector beginning with one of those classes must match the wrapper,
      // not a descendant that cannot exist (e.g. `.x .title` with `.x` on the
      // wrapper). Keep the class adjacent to the zero-specificity scope.
      const rootClassList = first?.type === 'pseudo' && first.value === ':is'
        && first.nodes?.every((item) => item.nodes.length === 1
          && item.first?.type === 'class' && rootClasses.has(item.first.value));
      if ((first?.type === 'class' && rootClasses.has(first.value)) || rootClassList) {
        sel.prepend(selectorParser.string({ value: whereScope }));
        return;
      }
      // Reverse-order prepends: each prepend pushes ahead of the current first node, so
      // inserting the combinator first then the scope yields `scope <combinator> <original…>`.
      sel.prepend(selectorParser.combinator({ value: ' ' }));
      sel.prepend(selectorParser.string({ value: whereScope }));
    });
  });
  try {
    return scoped.processSync(selector);
  } catch {
    // An invalid selector: the browser drops its rule.
    return undefined;
  }
}

/**
 * A bounded memo for a pure CSS projection of large, repeated input. Export
 * scopes the same site stylesheets once per route and device document; the
 * projection is a pure function of its key, so a hit returns the same bytes.
 * Only successful results are kept: an unparseable sheet throws every time.
 */
export class CssProjectionMemo {
  private readonly entries = new Map<string, string>();
  private size = 0;
  constructor(private readonly maxChars = 32 * 1024 * 1024, private readonly minInputChars = 4096) {}
  run(css: string, options: unknown, project: () => string): string {
    if (css.length < this.minInputChars) return project();
    const key = createHash('sha256').update(css).update('\0').update(JSON.stringify(options)).digest('base64');
    const cached = this.entries.get(key);
    if (cached !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached;
    }
    const projected = project();
    if (projected.length > this.maxChars) return projected;
    this.entries.set(key, projected);
    this.size += projected.length;
    for (const [oldest, value] of this.entries) {
      if (this.size <= this.maxChars) break;
      this.entries.delete(oldest);
      this.size -= value.length;
    }
    return projected;
  }
}

const scopedCssMemo = new CssProjectionMemo();

export function scopeCss(css: string, opts: ScopeOpts): string {
  // A URL rewriter is caller state, not part of the key.
  if (opts.rewriteUrl) return scopeCssUncached(css, opts);
  return scopedCssMemo.run(css, [opts.scope, opts.rootClasses ?? [], opts.scopeId ?? null, opts.documentRoots ?? null], () => scopeCssUncached(css, opts));
}

function scopeCssUncached(css: string, opts: ScopeOpts): string {
  const root = parseCss(css);
  const rootClasses = new Set(opts.rootClasses ?? []);

  // Hoist root font-size to a real :root rule so `rem` resolves correctly. The
  // scoper otherwise rewrites html/:root -> :where(scope) (body), which silently
  // breaks rem (rem is always root-relative). Only font-size needs the root anchor;
  // other html/:root declarations still scope to the wrapper. A combined selector
  // list like `html, .foo{font-size:..}` removes font-size from the whole rule
  // (acceptable — this pattern doesn't occur in rem-base root CSS).
  const rootFontSizes: string[] = [];
  root.walkRules((rule: Rule) => {
    // Only hoist TOP-LEVEL root font-size; leave @media/@supports/@keyframes-nested
    // rules to the normal scoping pass so a responsive root-font-size breakpoint
    // stays conditional instead of applying unconditionally.
    if (opts.documentRoots || rule.parent?.type !== 'root') return;
    const isRootSel = rule.selectors.some((s) => ROOT_ANCHOR.has(s.trim()));
    if (!isRootSel) return;
    rule.walkDecls(/^font-size$/i, (decl) => {
      rootFontSizes.push(decl.value.trim());
      decl.remove();
    });
    if (rule.nodes.length === 0) rule.remove();
  });

  root.walkRules((rule: Rule) => {
    if (
      rule.parent &&
      rule.parent.type === 'atrule' &&
      /keyframes$/i.test((rule.parent as { name?: string }).name ?? '')
    )
      return;
    const scoped = rule.selectors.map((s) => scopeSelector(s, opts.scope, rootClasses, opts.documentRoots));
    // Leave a browser-dropped rule as authored; it stays inert.
    if (scoped.every((selector) => selector !== undefined)) rule.selector = scoped.join(', ');
  });

  if (opts.scopeId) {
    const renamed = new Map<string, string>();
    root.walkAtRules(/^keyframes$/i, (at) => {
      const from = at.params.trim();
      const to = `${from}__${opts.scopeId}`;
      renamed.set(from, to);
      at.params = to;
    });
    if (renamed.size > 0) {
      root.walkDecls(/^(animation|animation-name)$/i, (decl) => {
        for (const [from, to] of renamed) {
          decl.value = decl.value.replace(new RegExp(`\\b${from}\\b`, 'g'), to);
        }
      });
    }
  }

  if (opts.rewriteUrl) {
    root.walkDecls((decl) => {
      decl.value = rewriteCssUrlReferences(decl.value, url => opts.rewriteUrl!(url) || url);
    });
  }

  const rootCss = rootFontSizes.length
    ? `:root{font-size:${rootFontSizes[rootFontSizes.length - 1]}}\n`
    : '';
  return rootCss + root.toString();
}
