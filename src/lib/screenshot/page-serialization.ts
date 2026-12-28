/**
 * Serialize one live source document into a static HTML artifact.
 *
 * `capturePageHtml` runs as a fixed phase list:
 *
 *   settle media sources → sync CSSOM into owner text → restore the initial pose
 *   → (hold motion) → serialize in one renderer task → read paint state → release
 *
 * The in-page serializing task is `serialize-document-facts.ts` (one probe,
 * one task) with its verdicts in `serialize-document-decisions.ts`; this
 * module only sequences the phases.
 */
import type { Frame, Page } from 'playwright';
import { RULE_MATCH_BUDGET, observeRuleMatches } from './rule-match-facts.js';
import { selectorMatchPlan } from './rule-match-decisions.js';
import { assignNodeIds, observeBoxTree, BOX_TREE_STYLES, NODE_ID_ATTRIBUTE, type BoxTreeObservation } from './box-tree.js';
import { INITIAL_SCROLL_CLASS_ATTRIBUTE, markReplacedFixedElements, observeRuntimeStateClasses, RUNTIME_STATE_CLASSES, SELF_PLAYING_ATTRIBUTE } from './initial-document.js';
import { CURRENT_SOURCE_ATTRIBUTE, parseSrcset, isSrcsetShaped } from '../srcset.js';
import { CSS_SHORTHAND_REPAIR_FACTORY_SOURCE } from './css-shorthand-repair.js';
import { portStaticShadowContent } from './shadow-content.js';
import { observeNativeControlState, NATIVE_CONTROL_STATE_ATTRIBUTE, wireNativeControlState } from '../native-control-state.js';
import { holdSourceMotion, readPaintState, readScriptedMotion, readScriptedPoses, releaseSourceMotion, type SerializedMotion } from './motion-hold.js';
import { readStills } from './player-swap.js';
import { cleanPortableScaffolding } from './portable-scaffolding.js';
import { type ProfileDiagnostic } from './manifest-queue.js';
import { restoreTopScrollState, settleDocument, waitForFonts } from './page-helpers.js';
import { isGoogleMapHost, portRenderedGoogleMaps } from './rendered-google-maps.js';
import { normalizeRetainedDocument } from './retained-document.js';
import { RUNTIME_STYLE_WRITES_KEY, type RuntimeStyleWrites } from './runtime-style-writes.js';
import { createSerializeDocumentProbe, installSerializeSnapshot, installSerializeTrials, serializeDocument as serializeDocumentTask, type SerializedDocumentFacts } from './serialize-document-facts.js';
import { SERIALIZE_DOCUMENT_DECISION_SOURCES } from './serialize-document-decisions.js';
import { SESSION_IMAGE_ATTRIBUTE } from './session-images.js';

interface IframeEvidenceAttributes { src: string; width: string; height: string }

const IFRAME_EVIDENCE_ATTRIBUTES: IframeEvidenceAttributes = {
	src: 'data-blocks-engine-capture-visual-iframe-src',
	width: 'data-blocks-engine-capture-visual-iframe-width',
	height: 'data-blocks-engine-capture-visual-iframe-height',
};

export async function capturePageHtml( page: Page | Frame, diagnostics?: ProfileDiagnostic[], serverHtml?: string, onBoxTree?: ( observation: BoxTreeObservation | undefined ) => void, onPainted?: ( reading: SerializedMotion ) => void ): Promise< string > {
	await settleMediaSources( page );
	await syncCssomStylesheets( page, serverHtml );
	// Screenshots, probes and the media/style settling above can leave the source
	// scrolled. Restore the initial pose immediately before taking the snapshot;
	// one-way class changes are restored on the snapshot below.
	await restoreTopScrollState( page );
	// The source's own timers stay held from serialization until its painted
	// state is read, so an autoplaying carousel cannot advance in between (#2007).
	const moving = onPainted ? await readScriptedMotion( page ) : [];
	const motionHeld = onPainted ? await holdSourceMotion( page ) : false;
	try {
		await markReplacedFixedElements( page );
		const result = await serializeDocument( page, Boolean( onBoxTree ), serverHtml );
		if ( onPainted ) onPainted( { ...await readPaintState( page ), poses: await readScriptedPoses( page ), moving, stills: await readStills( page ) } );
		onBoxTree?.( result.boxNodes );
		diagnostics?.push( ...result.findings );
		for ( const overlay of result.omittedOverlays ?? [] ) diagnostics?.push( { code: 'runtime_hidden_overlay_omitted', reason: `Omitted hidden runtime-appended body child ${ overlay } that the server document does not declare` } );
		for ( const omitted of result.omittedStyles ?? [] ) diagnostics?.push( { code: 'runtime_stylesheet_omitted', reason: `Omitted unmatched runtime stylesheet (${ omitted.bytes } bytes, ${ omitted.rules } rules)` } );
		return wireNativeControlState( result.html );
	} finally {
		if ( motionHeld ) await releaseSourceMotion( page );
		await clearLiveEvidence( page );
	}
}

/**
 * Write durable media sources, self-playing video evidence and visible iframe
 * evidence. Some runtimes attach media URLs after their player shell is
 * visible: only pages with source-less video elements get a bounded chance to
 * settle.
 */
async function settleMediaSources( page: Page | Frame ): Promise< void > {
	for ( let attempt = 0; attempt < 10 && ( await hydrateMediaSources( page ) ) === true; attempt++ ) {
		await page.waitForTimeout( 200 );
	}
}

/** One media pass; true while a video still has no source. */
function hydrateMediaSources( page: Page | Frame ): Promise< boolean > {
	return page.evaluate( ( { evidenceAttributes, selfPlayingAttribute } ) => {
		let pendingVideoSource = false;
		for ( const media of document.querySelectorAll( 'audio, video' ) ) {
			const source = media as HTMLMediaElement;
			const resolvedSource = source.currentSrc || source.src;
			// A script's play() sets no attribute. Record that the video runs by
			// itself (or already ran to its end) as evidence, never as an `autoplay`
			// the source did not have. Read before the `src` write below, which
			// reloads and stops the video; a retry pass keeps what the first one saw.
			if (
				source instanceof HTMLVideoElement && ! source.autoplay && ( ! source.paused || source.ended ) &&
				( source.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA || source.played.length > 0 )
			) source.setAttribute( selfPlayingAttribute, JSON.stringify( { muted: source.muted, loop: source.loop } ) );
			// A `blob:` URL (a Media Source Extensions stream, as HLS/DASH players
			// use) names an object that only exists in this page session, so the
			// copy would show a dead player. Drop it rather than persist it; the
			// live element keeps playing, since removing `src` does not reload it.
			// preserveStreamedVideoPosters keeps the element's visual weight.
			const isSessionUrl = ( value: string | null ) => /^blob:/i.test( value?.trim() ?? '' );
			for ( const child of source.querySelectorAll( 'source' ) ) {
				if ( isSessionUrl( child.getAttribute( 'src' ) ) ) child.remove();
			}
			if ( isSessionUrl( source.getAttribute( 'src' ) ) ) source.removeAttribute( 'src' );
			if ( isSessionUrl( resolvedSource ) ) {
				// Stream-backed: nothing durable to write, and nothing left to wait for.
			} else if ( resolvedSource ) source.setAttribute( 'src', resolvedSource );
			else if ( source instanceof HTMLVideoElement ) pendingVideoSource = true;
			for ( const property of [ 'autoplay', 'loop', 'muted' ] as const ) {
				if ( source[ property ] ) source.setAttribute( property, '' );
			}
			if ( source instanceof HTMLVideoElement && source.playsInline ) {
				source.setAttribute( 'playsinline', '' );
			}
		}
		for ( const frame of document.querySelectorAll( 'iframe' ) ) {
			for ( const attribute of Object.values( evidenceAttributes ) ) {
				frame.removeAttribute( attribute );
			}

			// A frame with no src of its own or with srcdoc is not a page to link to;
			// an empty src would resolve to this document's own URL.
			const rawSource = frame.hasAttribute( 'srcdoc' ) ? undefined : frame.getAttribute( 'src' )?.trim();
			if ( ! rawSource ) continue;
			let source: URL;
			try {
				source = new URL( rawSource, document.baseURI );
			} catch {
				continue;
			}
			const bounds = frame.getBoundingClientRect();
			const visible =
				bounds.width > 0 &&
				bounds.height > 0 &&
				Number.isFinite( bounds.width ) &&
				Number.isFinite( bounds.height ) &&
				( typeof frame.checkVisibility !== 'function' ||
					frame.checkVisibility( { checkOpacity: true, checkVisibilityCSS: true } ) );
			if ( source.protocol !== 'https:' || ! source.hostname || ! visible ) continue;

			frame.setAttribute( evidenceAttributes.src, source.href );
			frame.setAttribute( evidenceAttributes.width, String( Math.max( 1, Math.round( bounds.width ) ) ) );
			frame.setAttribute( evidenceAttributes.height, String( Math.max( 1, Math.round( bounds.height ) ) ) );
		}
		return pendingVideoSource;
	}, { evidenceAttributes: IFRAME_EVIDENCE_ATTRIBUTES, selfPlayingAttribute: SELF_PLAYING_ATTRIBUTE } );
}

/**
 * CSSOM mutations do not update a <style> element's text content, and constructed
 * sheets have no owner node at all, so neither survives markup serialization. Sync
 * each sheet from its active rules so the static capture preserves the styles the
 * browser is actually applying. Runs once, after media settling: appending inside
 * that retry loop would emit a duplicate <style> per attempt.
 *
 * Reading a rule's live cssText is itself lossy for one shape: a shorthand set via
 * var() (e.g. `font: var(--token)`) followed, in the same declaration, by an
 * explicit override of one of that shorthand's own longhands (e.g.
 * `font-style: normal`) becomes a "pending-substitution value" the CSSOM cannot
 * re-serialize — every longhand of the shorthand reads back as an empty
 * declaration and the shorthand itself disappears. getComputedStyle still resolves
 * it correctly; only the declaration *text* is unrecoverable through the CSSOM.
 * Repair against the <style> owner's own pre-mutation textContent (read below,
 * before it is overwritten) — see css-shorthand-repair.ts.
 */
async function syncCssomStylesheets( page: Page | Frame, serverHtml: string | undefined ): Promise< void > {
	const stylesRewritten = await page.evaluate(
		( { factorySrc, serverHtml, styleWritesKey } ) => {
			const styleWrites = ( window as unknown as Record< symbol, RuntimeStyleWrites | undefined > )[ Symbol.for( styleWritesKey ) ];
			let rewritten = false;
			const authoredStyles = new Set<string>();
			if ( serverHtml ) {
				const baseline = new DOMParser().parseFromString( serverHtml, 'text/html' );
				for ( const style of baseline.querySelectorAll( 'style' ) ) authoredStyles.add( style.textContent ?? '' );
			}
			for ( const style of serverHtml ? Array.from( document.querySelectorAll( 'style' ) ) : [] ) {
				if ( authoredStyles.has( style.textContent ?? '' ) ) continue;
				let rules: CSSRuleList;
				try { rules = style.sheet?.cssRules ?? ([] as unknown as CSSRuleList); } catch { continue; }
				const selectors: string[] = [];
				const collect = ( list: CSSRuleList ) => { for ( const rule of Array.from( list ) ) {
					if ( rule instanceof CSSStyleRule ) selectors.push( rule.selectorText );
					else if ( 'cssRules' in rule ) collect( ( rule as CSSGroupingRule ).cssRules );
				} };
				collect( rules );
				if ( selectors.length && ! selectors.some( selector => { try { return document.querySelector( selector ) !== null; } catch { return true; } } ) ) {
					const bytes = new TextEncoder().encode( style.textContent ?? '' ).length;
					style.remove();
					( window as typeof window & { __dlaOmittedRuntimeStyles?: Array<{ bytes: number; rules: number }> } ).__dlaOmittedRuntimeStyles ??= [];
					( window as typeof window & { __dlaOmittedRuntimeStyles?: Array<{ bytes: number; rules: number }> } ).__dlaOmittedRuntimeStyles!.push( { bytes, rules: selectors.length } );
				}
			}
			const repairShorthandVarCollapse = new Function( 'return (' + factorySrc + ')' )()();
			const sheets = new Set( [ ...document.styleSheets, ...document.adoptedStyleSheets ] );
			for ( const sheet of sheets ) {
				// Replacing an inactive owner's text can activate it and change the
				// selected titled set. Serialize only the applied CSSOM state.
				if ( sheet.disabled ) continue;
				const owner = sheet.ownerNode;
				if ( owner instanceof HTMLLinkElement ) continue;
				let cssText = '';
				try {
					cssText = Array.from( sheet.cssRules ).map( ( rule ) => rule.cssText ).join( '\n' );
				} catch {
					// Cross-origin sheet: .cssRules throws. Its <link> is captured separately.
					continue;
				}
				if ( ! cssText ) continue;
				if ( owner instanceof HTMLStyleElement && document.documentElement.contains( owner ) ) {
					// Stylesheets copied from a linked resource already have their source
					// text in the DOM. Replacing it with Chromium's cssRules serialization
					// can change nested/media CSS semantics (notably responsive form grids).
					// Keep the source text; constructed sheets still use the active rules
					// below because they have no serializable owner node.
					if ( owner.hasAttribute( 'data-href' ) ) continue;
					const sourceText = owner.textContent ?? '';
					// Compare parsed rules, not formatting. Re-parsing the live owner even
					// with equivalent text resets its FontFaces and runtime measurements.
					const sourceSheet = new CSSStyleSheet();
					sourceSheet.replaceSync( sourceText );
					const sourceRules = Array.from( sourceSheet.cssRules ).map( rule => rule.cssText ).join( '\n' );
					if ( sourceRules === cssText ) continue;
					owner.textContent = repairShorthandVarCollapse( cssText, sourceText );
					// A later load-time restore must keep the rules just copied in.
					styleWrites?.sheetTextSynced( owner, sourceText, owner.textContent );
					rewritten = true;
					continue;
				}
				const style = document.createElement( 'style' );
				style.setAttribute( 'data-blocks-engine-capture-constructed-stylesheet', '' );
				style.textContent = cssText;
				document.head.appendChild( style );
				rewritten = true;
			}
			return rewritten;
		},
		{ factorySrc: CSS_SHORTHAND_REPAIR_FACTORY_SOURCE.factorySrc, serverHtml: serverHtml ?? '', styleWritesKey: RUNTIME_STYLE_WRITES_KEY }
	);
	if ( stylesRewritten ) {
		await waitForFonts( page );
		// Font events can schedule runtime geometry writes after fonts.ready.
		await settleDocument( page, 'stable', { quietMs: 500, timeoutMs: 5_000 } );
	}
}

/**
 * Serialize in the renderer's current task. page.content() round-trips through
 * DevTools and can race framework hydration, pairing a newer class namespace
 * with older CSS. The installed source cleanup sweeps first, in this same
 * task: the settle and media waits above give the source time to mount a
 * widget after the last sweep, and no source script runs between these two.
 */
async function serializeDocument( page: Page | Frame, captureBoxes: boolean, serverHtml: string | undefined ): Promise< SerializedDocumentFacts > {
	// The probe is created and extended without touching the document; the
	// cleanup sweep, entrance stamp, trial writes, snapshot and their restores
	// are one in-page task (`serializeDocument` in serialize-document-facts.ts).
	const probe = await page.evaluateHandle( createSerializeDocumentProbe, {
		decisions: SERIALIZE_DOCUMENT_DECISION_SOURCES,
		parseSrcset: parseSrcset.toString(),
		isSrcsetShaped: isSrcsetShaped.toString(),
		assignNodeIds: assignNodeIds.toString(),
		observeNativeControlState: observeNativeControlState.toString(),
		portRenderedGoogleMaps: portRenderedGoogleMaps.toString(),
		isGoogleMapHost: isGoogleMapHost.toString(),
		cleanPortableScaffolding: cleanPortableScaffolding.toString(),
		portStaticShadowContent: portStaticShadowContent.toString(),
		normalizeRetainedDocument: normalizeRetainedDocument.toString(),
		observeRuntimeStateClasses: observeRuntimeStateClasses.toString(),
		observeBoxTree: observeBoxTree.toString(),
		observeRuleMatches: observeRuleMatches.toString(),
		selectorMatchPlan: selectorMatchPlan.toString(),
	} );
	try {
		await probe.evaluate( installSerializeTrials );
		await probe.evaluate( installSerializeSnapshot );
		return await probe.evaluate( serializeDocumentTask, {
			captureBoxes,
			boxTreeProperties: BOX_TREE_STYLES,
			ruleMatchBudget: RULE_MATCH_BUDGET,
			nodeIdAttribute: NODE_ID_ATTRIBUTE,
			controlAttribute: NATIVE_CONTROL_STATE_ATTRIBUTE,
			initialScrollClassAttribute: INITIAL_SCROLL_CLASS_ATTRIBUTE,
			runtimeStateClassesAttribute: RUNTIME_STATE_CLASSES,
			currentSourceAttribute: CURRENT_SOURCE_ATTRIBUTE,
			sessionImageAttribute: SESSION_IMAGE_ATTRIBUTE,
			iframeEvidenceAttributes: IFRAME_EVIDENCE_ATTRIBUTES,
			serverHtml: serverHtml ?? '',
		} );
	} finally {
		try { await probe.dispose(); } catch { /* the page may already be gone */ }
	}
}

/** Evidence stamped on the live page belongs to the serialized document only. */
function clearLiveEvidence( page: Page | Frame ): Promise< void > {
	return page.evaluate( ( { evidenceAttributes, selfPlayingAttribute } ) => {
		for ( const video of document.querySelectorAll( 'video' ) ) video.removeAttribute( selfPlayingAttribute );
		for ( const frame of document.querySelectorAll( 'iframe' ) ) {
			for ( const attribute of Object.values( evidenceAttributes ) ) {
				frame.removeAttribute( attribute );
			}
		}
	}, { evidenceAttributes: IFRAME_EVIDENCE_ATTRIBUTES, selfPlayingAttribute: SELF_PLAYING_ATTRIBUTE } );
}
