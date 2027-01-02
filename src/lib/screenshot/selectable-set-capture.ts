/**
 * Selectable-set and choice-group capture (`captureSelectableSetStates`), split
 * into page facts and Node decisions. `selectable-set-facts.ts` builds one
 * in-page probe (`createSelectableProbe`, then `extendSelectableProbe` on the
 * same object) and runs per-group collectors on it: group discovery, bounded
 * member activations and observation windows, choice-group restores and
 * replays, shared-region drives and restores. `selectable-set-decisions.ts`
 * owns initial selection, discovery folding, shared-region choice, group
 * verdicts, replay verdicts and record projection, covered by a browser-free
 * table test; `selectable-set-realm.test.ts` runs it through the probe realm.
 */
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import type { JSHandle, Page } from 'playwright';
import { dialogDismissalBinding, type CapturedDialogInteraction } from './interaction-capture.js';
import { hydrateDisclosureContent } from './dynamic-content.js';
import { openDisposableProbe } from './disposable-probe.js';
import { lockMainFrameNavigation } from './probe-guards.js';
import type { CapturedResourceStore } from './resource-capture.js';
import { orElse } from '../failure-class.js';
import {
	DETERMINED_REPLAY,
	EMPTY_DISCOVERY,
	MAX_DISCOVERY_PROBES,
	drivableGroup,
	drivenReplay,
	finalizeChoiceRecords,
	foldDiscovery,
	groupVerdict,
	historyReplay,
	regionMemberCaptured,
	replayHistories,
	restoreFailedReplay,
	selectableInteraction,
	selectedMemberIndex,
	type RawSelectableRecord,
} from './selectable-set-decisions.js';
import {
	activateRegionMember,
	beginSelectableGroup,
	collectSelectableGroups,
	createSelectableProbe,
	driveChoiceMember,
	extendSelectableProbe,
	finishChoiceGroup,
	finishSharedRegion,
	probeSelectableMember,
	readSelectableDiscovery,
	readSelectableGroup,
	recordRegionMember,
	replayChoiceHistory,
	selectableOutcome,
	startChoiceCapture,
	startSharedRegion,
	type SelectableProbe,
	type SelectableProbeCore,
} from './selectable-set-facts.js';

export { CHOICE_GROUP_KIND, SELECTABLE_SET_KIND } from './selectable-set-decisions.js';

export const SELECTABLE_SET_LIMITS = {
	maxSets: 3,
	maxMembers: 24,
	// Leave room under the enclosing 30s phase cap for restoration and projection.
	maxDriveMs: 15_000,
	maxHtmlBytes: 512 * 1024,
	settleMs: 500,
	quietMs: 150,
	busyMs: 2_500,
	maxCandidateScan: 1_500,
	maxPointerCandidates: 80,
	maxProbeGroups: 9,
} as const;

export interface SelectableSetCaptureOptions {
	maxSets?: number;
	maxMembers?: number;
	maxDriveMs?: number;
	maxHtmlBytes?: number;
	settleMs?: number;
	maxCandidateScan?: number;
	maxPointerCandidates?: number;
	maxProbeGroups?: number;
	/** Selector of elements never treated as selectable members (see probe-exclusions.ts). */
	skip?: string;
}

/**
 * Reflow-only documents can expose an extra picker below a breakpoint. Drive
 * only desktop-hidden pressed buttons, on a fresh narrow load: a resize can
 * reveal the row but not reproduce its initial selection or result set.
 */
export async function capturePhoneSelectableSets(
	page: Page,
	viewport: { width: number; height: number },
	options: Pick<SelectableSetCaptureOptions, 'skip' | 'settleMs'> & { resourceStore?: CapturedResourceStore } = {}
): Promise<CapturedDialogInteraction[]> {
	await ensurePageHelpers( page );
	const candidates = await page.evaluate( skip => {
		const selectors: string[] = [];
		for ( const button of document.querySelectorAll( 'button[aria-pressed]' ) ) {
			if ( ( skip && button.matches( skip ) ) || window.__dlaPage.visible( button, { opacity: 'own' } ) ) continue;
			const selector = window.__dlaPage.selectorPath( button, { stop: document.body, prefix: 'body > ', id: 'unique-target', index: 'if-repeated', escape: 'punctuation' } );
			if ( document.querySelectorAll( selector ).length === 1 ) selectors.push( selector );
		}
		return selectors.slice( 0, 48 );
	}, options.skip );
	if ( candidates.length < 2 ) return [];
	const { probe, open } = await openDisposableProbe( page, { label: 'narrow selectable set', purpose: 'selectable-probe', resourceStore: options.resourceStore } );
	try {
		await probe.setViewportSize( viewport );
		await open();
		const release = await lockMainFrameNavigation( probe );
		try {
			return ( await captureSelectableSetStates( probe, {
				settleMs: options.settleMs,
				skip: `:not(button[aria-pressed]:is(${ candidates.join( ',' ) }))`,
			} ) ).filter( state => state.kind === 'selectable-set' && state.status === 'captured' );
		} finally { await release(); }
	} finally { await probe.close(); }
}

/**
 * Capture the "N selectable members drive one shared region" shape.
 *
 * Dialogs and disclosures each bind one trigger to one surface. This shape is
 * different: a repeated cluster of activatable siblings (tabs, pickers, a
 * locator list, a map of zones) mutates a region *outside* the cluster, and
 * that region's content varies per member. Recognition is structural — repeated
 * selectable targets plus a confirmed shared mutation — not vendor- or
 * media-specific.
 *
 * Candidacy is broad: ARIA/button semantics *or* a computed `cursor: pointer`
 * (the CSS fact, not a class name). Confirmation is strict: two distinct
 * contents in the same outside region. Pointer-only SVG zones, seat pickers,
 * and chart legends have no role/tabindex; they still qualify as candidates.
 *
 * Runs after baseline HTML/screenshots so probing cannot rewrite the initial
 * capture. Each drive restores the region before the next member, and the
 * original selection is restored before returning.
 */
export async function captureSelectableSetStates(
	page: Page,
	options: SelectableSetCaptureOptions = {}
): Promise< CapturedDialogInteraction[] > {
	await ensurePageHelpers(page);
	const started = Date.now();
	const maxSets = options.maxSets ?? SELECTABLE_SET_LIMITS.maxSets;
	const maxMembers = options.maxMembers ?? SELECTABLE_SET_LIMITS.maxMembers;
	const maxDriveMs = options.maxDriveMs ?? SELECTABLE_SET_LIMITS.maxDriveMs;
	const maxHtmlBytes = options.maxHtmlBytes ?? SELECTABLE_SET_LIMITS.maxHtmlBytes;
	const settleMs = options.settleMs ?? SELECTABLE_SET_LIMITS.settleMs;
	const maxCandidateScan = options.maxCandidateScan ?? SELECTABLE_SET_LIMITS.maxCandidateScan;
	const maxPointerCandidates =
		options.maxPointerCandidates ?? SELECTABLE_SET_LIMITS.maxPointerCandidates;
	const maxProbeGroups = options.maxProbeGroups ?? SELECTABLE_SET_LIMITS.maxProbeGroups;

	let raw: RawSelectableRecord[];
	try {
		const dismissBinding = await dialogDismissalBinding( page );
		// Every collector receives the probe as its handle's receiver, never nested
		// in an argument object: the capture's probe realm passes handles only at the
		// top level, so a nested handle would arrive as a plain serialized value.
		const core = await page.evaluateHandle( createSelectableProbe, {
			dismissBinding,
			maxMembers,
			maxDriveMs,
			settleMs,
			quietMs: SELECTABLE_SET_LIMITS.quietMs,
			busyMs: SELECTABLE_SET_LIMITS.busyMs,
			maxCandidateScan,
			maxPointerCandidates,
			...( options.skip ? { skip: options.skip } : {} ),
		} ) as JSHandle< SelectableProbeCore >;
		try {
			const probe = await core.evaluateHandle( extendSelectableProbe ) as JSHandle< SelectableProbe >;
			try {
				raw = await driveSelectableGroups( probe, { maxSets, maxMembers, maxProbeGroups } );
			} finally {
				await probe.dispose().catch( orElse( undefined ) );
			}
		} finally {
			await core.dispose().catch( orElse( undefined ) );
		}
	} catch ( error ) {
		return [
			selectableInteraction(
				{
					status: 'click-failed',
					trigger: { selector: 'html', tag: 'html' },
					set: { selector: 'html', size: 0, index: 0 },
					error: ( error instanceof Error ? error.message : String( error ) ).slice( 0, 500 ),
				},
				maxHtmlBytes
			),
		];
	}
	// Rebuilt category subtrees need their own observed answers. Matching a
	// duplicate question label to an answer from another state is ambiguous.
	// Re-drive only confirmed states containing unassociated disclosure controls.
	const deadline = started + maxDriveMs;
	const restores = new Set<string>();
	try {
		for (const record of raw) {
			if (record.status !== 'captured' || record.choiceGroup || !record.region?.html || !record.region.html.includes('aria-expanded="false"')) continue;
			if (Date.now() >= deadline) break;
			if (record.restoreSelector) restores.add(record.restoreSelector);
			try {
				const questions = [...record.region.html.matchAll(/<h[1-6][^>]*>(.*?)<\/h[1-6]>/g)].map(match => match[1].replace(/<[^>]+>/g, '').trim()).filter(Boolean).slice(0, 3);
				await page.locator(record.trigger.selector).first().evaluate((element: HTMLElement) => element.click());
				await page.waitForTimeout(settleMs);
				const selected = await page.locator(record.trigger.selector).first().evaluate(element => element.getAttribute('aria-selected') ?? element.getAttribute('aria-pressed')).catch(orElse( null ));
				const local = page.locator(record.region.selector).first();
				const regionText = await local.innerText().catch(orElse( '' ));
				if (selected === 'false' || (questions.length && !questions.some(question => regionText.includes(question)))) continue;
				if (!await local.locator('[aria-expanded="false"]:not([aria-haspopup])').count()) continue;
				await hydrateDisclosureContent(page, record.region.selector);
				record.region.html = await local.evaluate(element => {
				const clone = element.cloneNode(true) as Element;
				clone.querySelectorAll('script,style,noscript,iframe').forEach(node => node.remove());
				for (const node of [clone, ...Array.from(clone.querySelectorAll('*'))]) {
					for (const attribute of Array.from(node.attributes)) if (/^on/i.test(attribute.name) || attribute.name.startsWith('data-lib-selectable')) node.removeAttribute(attribute.name);
				}
				return clone.outerHTML;
				});
			} catch (error) {
				record.error = `Disclosure hydration failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500);
			}
		}
	} finally {
		for (const selector of restores) {
			await page.locator(selector).first().evaluate((element: HTMLElement) => element.click()).catch(orElse( undefined ));
			await page.waitForTimeout(settleMs);
		}
	}
	return raw.map( ( record ) => selectableInteraction( record, maxHtmlBytes ) );
}

/**
 * Run the selectable-set collectors in order, deciding between them in Node.
 * Each group is discovered (a few bounded activations), classified, then
 * driven member by member as a choice group or a shared-region set.
 */
async function driveSelectableGroups(
	probe: JSHandle< SelectableProbe >,
	limits: { maxSets: number; maxMembers: number; maxProbeGroups: number }
): Promise< RawSelectableRecord[] > {
	const records: RawSelectableRecord[] = [];
	// Main's single callback kept only an array result; anything else meant no
	// records. Keep that: a non-count answer drives no group.
	const counted: unknown = await probe.evaluate( collectSelectableGroups );
	const groupCount = Number.isInteger( counted ) ? counted as number : 0;
	let capturedSets = 0;
	let probedGroups = 0;
	for ( let groupIndex = 0; groupIndex < groupCount; groupIndex++ ) {
		const read = await probe.evaluate( readSelectableGroup, groupIndex );
		if ( ! read.unique ) continue;
		const original = selectedMemberIndex( read.selection );
		if ( capturedSets >= limits.maxSets ) break;
		if ( probedGroups >= limits.maxProbeGroups ) break;
		const begun = await probe.evaluate( beginSelectableGroup, { index: groupIndex, ...( original !== undefined ? { original } : {} ) } );
		if ( 'expired' in begun ) {
			records.push( begun.expired );
			break;
		}
		// Nothing was activated, so an undrivable group neither records an
		// outcome nor counts against the probed-group cap.
		if ( ! drivableGroup( { candidateCount: begun.initialTextLengths.length, sameMemberParent: begun.sameMemberParent } ) ) continue;
		probedGroups++;

		let discovery = EMPTY_DISCOVERY;
		const probeLimit = Math.min( begun.memberCount, MAX_DISCOVERY_PROBES );
		for ( let index = 0; index < probeLimit; index++ ) {
			const fact = await probe.evaluate( probeSelectableMember, index );
			if ( fact.kind === 'expired' ) break;
			const folded = foldDiscovery( discovery, index, fact );
			discovery = folded.state;
			if ( folded.stop ) break;
		}
		const { navigated, sameMemberParent } = await probe.evaluate( readSelectableDiscovery );
		const verdict = groupVerdict( { ...begun, discovery, navigated, sameMemberParent } );
		if ( verdict.kind === 'outcome' ) {
			records.push( await probe.evaluate( selectableOutcome, verdict ) );
			continue;
		}
		const drivenCount = Math.min( begun.memberCount, limits.maxMembers );
		if ( verdict.kind === 'choice' ) {
			records.push( ...await driveChoiceGroup( probe, discovery.observations.length, drivenCount, begun.memberCount ) );
		} else {
			records.push( ...await driveSharedRegion( probe, verdict.regionIdx, drivenCount ) );
		}
		capturedSets++;
	}
	return records;
}

/** Capture every member's choice-group transition and prove how it replays. */
async function driveChoiceGroup(
	probe: JSHandle< SelectableProbe >,
	observed: number,
	drivenCount: number,
	memberCount: number
): Promise< RawSelectableRecord[] > {
	const records = await probe.evaluate( startChoiceCapture, drivenCount );
	let captured = records.length;
	let replay = DETERMINED_REPLAY;
	for ( let index = observed; index < drivenCount; index++ ) {
		const fact = await probe.evaluate( driveChoiceMember, index );
		if ( fact.kind === 'expired' ) break;
		if ( fact.kind === 'restore-failed' ) {
			replay = restoreFailedReplay( replay, fact.error );
			break;
		}
		records.push( fact.record );
		if ( fact.kind === 'captured' ) captured++;
	}
	replay = drivenReplay( replay, captured, memberCount );
	if ( replay.replay === 'activation-determined' && captured === memberCount ) {
		for ( const { name, history } of replayHistories( memberCount ) ) {
			if ( replay.replay === 'unsupported' ) break;
			replay = historyReplay( replay, name, await probe.evaluate( replayChoiceHistory, history ) );
		}
	}
	const { restored, fallback, inert, scroller, effects } = await probe.evaluate( finishChoiceGroup );
	if ( inert ) return [ await probe.evaluate( selectableOutcome, { status: 'no-dialog' as const, index: 0, error: 'shared region did not vary' } ) ];
	return finalizeChoiceRecords( records, {
		replay,
		restored,
		coverage: captured === memberCount ? 'complete' : 'partial',
		fallback,
		scroller,
		effects,
	} );
}

/** Drive each member against the confirmed shared region, then restore it. */
async function driveSharedRegion(
	probe: JSHandle< SelectableProbe >,
	regionIdx: number,
	drivenCount: number
): Promise< RawSelectableRecord[] > {
	const records: RawSelectableRecord[] = [];
	await probe.evaluate( startSharedRegion, regionIdx );
	for ( let index = 0; index < drivenCount; index++ ) {
		const fact = await probe.evaluate( activateRegionMember, index );
		if ( fact.kind === 'expired' ) break;
		if ( fact.kind === 'failed' ) {
			records.push( fact.record );
			if ( fact.navigated ) break;
			continue;
		}
		records.push( await probe.evaluate( recordRegionMember, { index, captured: regionMemberCaptured( fact ) } ) );
	}
	await probe.evaluate( finishSharedRegion );
	return records;
}
