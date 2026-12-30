// src/lib/screenshot/selectable-set-decisions.ts
//
// Node-side decisions for selectable-set capture. The in-page collectors in
// selectable-set-facts.ts drive the live document and return plain facts;
// every selection, threshold, comparison and record fold over those facts
// lives here, where a fixture test covers it without a browser. A decision
// that feeds a later in-page mutation runs between two evaluates.
//
import type { CapturedDialogInteraction, ChoiceEffect } from './interaction-capture.js';

export const SELECTABLE_SET_KIND = 'selectable-set' as const;
export const CHOICE_GROUP_KIND = 'choice-group' as const;

/** Reason recorded when source actions cannot put a choice group back. */
export const CHOICE_RESTORE_FAILURE = 'source actions did not restore the initial choice state';

/** Smallest visible-text length range that marks a region as varying per member. */
export const MIN_REGION_TEXT_RANGE = 24;

/** Discovery activates at most this many members of one group. */
export const MAX_DISCOVERY_PROBES = 4;

/** Raw, plain-object record returned across the `page.evaluate` boundary. */
export interface RawSelectableRecord {
	status: 'captured' | 'no-dialog' | 'click-failed';
	trigger: { selector: string; tag: string; id?: string; role?: string; label?: string };
	region?: { selector: string; tag: string; id?: string; role?: string; html?: string };
	set: { selector: string; size: number; index: number };
	choiceGroup?: {
		group: {
			selector: string;
			tag: string;
			id?: string;
			label?: string;
			labelSelector?: string;
			formSelector?: string;
		};
		choices: Array< {
			index: number;
			selector: string;
			tag: string;
			id?: string;
			role?: string;
			label?: string;
			value: string | null;
		} >;
		transition: { selectedIndex: number; selected: Array< boolean | null >; html: string };
		replay: 'activation-determined' | 'unsupported';
		replayReason?: string;
		restoration: 'verified' | 'unverified';
		coverage: 'complete' | 'partial';
		scroller?: { selector: string; tag: string; children: number[] };
		effects?: ChoiceEffect[];
	};
	error?: string;
	restoreSelector?: string;
}

// ---------------------------------------------------------------------------
// Initial selection
// ---------------------------------------------------------------------------

/** One member's selection evidence, read before the group is driven. */
export interface SelectionFact {
	/** `aria-selected`, `aria-pressed` or `aria-current` is `"true"`. */
	flagged: boolean;
	/** The member's `class` attribute (empty when absent). */
	className: string;
}

/**
 * The member selected before probing: the first one an ARIA state marks, or
 * else the only member whose class list no peer shares. Undefined when the
 * selection cannot be told apart.
 */
export function selectedMemberIndex( members: SelectionFact[] ): number | undefined {
	const aria = members.findIndex( ( member ) => member.flagged );
	if ( aria >= 0 ) return aria;
	const counts = new Map< string, number >();
	for ( const { className } of members ) counts.set( className, ( counts.get( className ) ?? 0 ) + 1 );
	const unique = members.flatMap( ( member, index ) => ( counts.get( member.className ) === 1 ? [ index ] : [] ) );
	return unique.length === 1 ? unique[ 0 ] : undefined;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/** What one discovery activation left behind once its observation window closed. */
export interface MemberObservationFact {
	kind: 'observed';
	/** The member acted outside the document (it opened another window). */
	external: boolean;
	/** The activation spent an observation window (false when it was skipped). */
	watched: boolean;
	/** The choice group's markup differs from its initial snapshot. */
	groupChanged: boolean;
	/** Per region candidate, the ordinal of its fingerprint; 0 is the initial one. */
	fps: number[];
	/** Per region candidate, the length of its visible text. */
	textLengths: number[];
	/** Each member's observed selection state. */
	selected: Array< boolean | null >;
}

export type MemberProbeFact =
	| { kind: 'expired' }
	| { kind: 'restore-failed'; error?: string }
	| { kind: 'failed'; error: string; navigated: boolean }
	| MemberObservationFact;

export interface DiscoveryState {
	observations: MemberObservationFact[];
	/** Activations that left the group and every candidate untouched. */
	inertProbes: number;
	discoveryError?: { index: number; error: string };
}

export const EMPTY_DISCOVERY: DiscoveryState = { observations: [], inertProbes: 0 };

/**
 * Fold one discovery activation. Members of one set behave alike: two inert
 * members show the set drives nothing outside it, and an external hand-off
 * would only repeat for every peer, so either ends discovery.
 */
export function foldDiscovery(
	state: DiscoveryState,
	index: number,
	fact: Exclude< MemberProbeFact, { kind: 'expired' } >
): { state: DiscoveryState; stop: boolean } {
	if ( fact.kind === 'restore-failed' ) {
		return {
			state: { ...state, discoveryError: state.discoveryError ?? { index, error: fact.error ?? CHOICE_RESTORE_FAILURE } },
			stop: true,
		};
	}
	if ( fact.kind === 'failed' ) {
		return {
			state: { ...state, discoveryError: state.discoveryError ?? { index, error: fact.error } },
			stop: fact.navigated,
		};
	}
	const inert = fact.watched && ! fact.groupChanged && fact.fps.every( ( fp ) => fp === 0 );
	return {
		state: {
			...state,
			observations: [ ...state.observations, fact ],
			inertProbes: state.inertProbes + Number( inert ),
		},
		stop: fact.external || state.inertProbes + Number( inert ) >= 2,
	};
}

/**
 * The candidate that varied across activations with the widest visible-text
 * length range (at least `MIN_REGION_TEXT_RANGE`), or -1 when none did.
 */
export function sharedRegionIndex(
	initialTextLengths: number[],
	observations: Array< Pick< MemberObservationFact, 'fps' | 'textLengths' > >
): number {
	let regionIdx = -1;
	let bestRange = 0;
	for ( let index = 0; index < initialTextLengths.length; index++ ) {
		const fps = new Set( [ 0, ...observations.map( ( observation ) => observation.fps[ index ] ) ] );
		if ( fps.size < 2 ) continue;
		const lengths = [ initialTextLengths[ index ]!, ...observations.map( ( observation ) => observation.textLengths[ index ]! ) ];
		const range = Math.max( ...lengths ) - Math.min( ...lengths );
		if ( range >= MIN_REGION_TEXT_RANGE && range > bestRange ) {
			bestRange = range;
			regionIdx = index;
		}
	}
	return regionIdx;
}

/**
 * Whether a group can reach any verdict but an outcome, decided before any
 * member is activated. A shared-region verdict needs an outside region
 * candidate, and a choice-group verdict needs every member under one parent.
 * A group with neither can only end `no-dialog`, so driving it spends
 * observation windows on a foregone answer (repeated card parts spread over
 * separate branches of one tile are the common case).
 */
export function drivableGroup( facts: { candidateCount: number; sameMemberParent: boolean } ): boolean {
	return facts.candidateCount > 0 || facts.sameMemberParent;
}

export interface GroupDiscoveryFacts {
	discovery: DiscoveryState;
	/** A discovery or restoration activation left the route. */
	navigated: boolean;
	/** Every member shares one parent element. */
	sameMemberParent: boolean;
	/** Every member carries `aria-pressed`. */
	toggleGroup: boolean;
	initialSelected: Array< boolean | null >;
	initialTextLengths: number[];
}

export type GroupVerdict =
	| { kind: 'outcome'; status: 'click-failed' | 'no-dialog'; index: number; error: string }
	| { kind: 'choice' }
	| { kind: 'region'; regionIdx: number };

/**
 * What a discovered group is: a failed drive, a choice group whose own
 * markup is the state, a set driving one shared outside region, or neither.
 */
export function groupVerdict( facts: GroupDiscoveryFacts ): GroupVerdict {
	const { discovery, navigated, sameMemberParent, toggleGroup, initialSelected, initialTextLengths } = facts;
	const { observations, discoveryError } = discovery;
	const regionIdx = sharedRegionIndex( initialTextLengths, observations );
	if ( navigated ) {
		return { kind: 'outcome', status: 'click-failed', index: discoveryError?.index ?? 0, error: discoveryError?.error ?? 'navigated' };
	}
	const choiceGroupChanged = observations.some( ( observation ) => observation.groupChanged );
	// A segmented control keeps exactly one member pressed before and after
	// every probe; its pressed state is a view switch, so a varying region
	// is its content. Independent toggles (none or several pressed) are not.
	const pressedCount = ( selected: Array< boolean | null > ) => selected.filter( ( value ) => value === true ).length;
	const exclusivePressed =
		toggleGroup &&
		observations.length > 0 &&
		pressedCount( initialSelected ) === 1 &&
		observations.every( ( observation ) => pressedCount( observation.selected ) === 1 );
	// A labeled tablist may itself update selection attributes while also
	// driving a distinct outside content region. Prefer the content evidence
	// when both change; the choice-group snapshot alone cannot represent that
	// collection transition.
	if ( choiceGroupChanged && sameMemberParent && ( regionIdx < 0 || ( toggleGroup && ! exclusivePressed ) ) ) {
		return { kind: 'choice' };
	}
	if ( regionIdx >= 0 ) return { kind: 'region', regionIdx };
	if ( discoveryError && observations.length === 0 ) {
		return { kind: 'outcome', status: 'click-failed', index: discoveryError.index, error: discoveryError.error };
	}
	return {
		kind: 'outcome',
		status: 'no-dialog',
		index: 0,
		error: initialTextLengths.length === 0 ? 'no shared-region candidate' : 'shared region did not vary',
	};
}

// ---------------------------------------------------------------------------
// Choice groups
// ---------------------------------------------------------------------------

export interface ReplayState {
	replay: 'activation-determined' | 'unsupported';
	replayReason?: string;
}

export const DETERMINED_REPLAY: ReplayState = { replay: 'activation-determined' };

function unsupported( state: ReplayState, reason: string ): ReplayState {
	return { replay: 'unsupported', replayReason: state.replayReason ?? reason };
}

/** A choice member drive that could not restore the initial state first. */
export function restoreFailedReplay( state: ReplayState, error?: string ): ReplayState {
	return unsupported( state, error ?? CHOICE_RESTORE_FAILURE );
}

/** After the drive: replay is only determinable when every member was captured. */
export function drivenReplay( state: ReplayState, captured: number, members: number ): ReplayState {
	return captured !== members ? unsupported( state, 'choice group drive was truncated' ) : state;
}

/** The two activation histories that prove replay is activation-determined. */
export function replayHistories( members: number ): Array< { name: string; history: number[] } > {
	return [
		{ name: 'repeated', history: [ 0, 0 ] },
		{ name: 'alternate', history: members > 1 ? [ 0, 1, 0 ] : [ 0, 0 ] },
	];
}

export type HistoryReplayFact =
	| { kind: 'ok' }
	| { kind: 'restore-failed'; error?: string }
	| { kind: 'activation-failed'; error: string }
	| { kind: 'history-dependent' };

/** Fold one replayed activation history into the replay verdict. */
export function historyReplay( state: ReplayState, name: string, fact: HistoryReplayFact ): ReplayState {
	if ( fact.kind === 'restore-failed' ) return restoreFailedReplay( state, fact.error );
	if ( fact.kind === 'activation-failed' ) return unsupported( state, `${ name } activation failed: ${ fact.error }` );
	if ( fact.kind === 'history-dependent' ) return unsupported( state, `${ name } activation was history-dependent` );
	return state;
}

/**
 * Stamp the group-level verdicts onto every captured choice transition. A
 * drive that captured nothing records the fallback failure instead.
 */
export function finalizeChoiceRecords(
	records: RawSelectableRecord[],
	{ replay, restored, coverage, fallback, scroller, effects }: {
		replay: ReplayState;
		restored: boolean;
		coverage: 'complete' | 'partial';
		fallback: RawSelectableRecord;
		scroller?: NonNullable< RawSelectableRecord[ 'choiceGroup' ] >[ 'scroller' ];
		effects?: ChoiceEffect[];
	}
): RawSelectableRecord[] {
	if ( records.length === 0 ) {
		return [ { ...fallback, error: replay.replayReason ?? 'choice group could not be restored for capture' } ];
	}
	return records.map( ( record ) => record.choiceGroup
		? {
			...record,
			choiceGroup: {
				...record.choiceGroup,
				replay: replay.replay,
				replayReason: replay.replayReason,
				restoration: restored ? 'verified' : 'unverified',
				coverage,
				...( scroller ? { scroller } : {} ),
				...( effects?.length ? { effects } : {} ),
			},
		}
		: record );
}

// ---------------------------------------------------------------------------
// Shared regions
// ---------------------------------------------------------------------------

/** A region member is captured when it changed the region or was already selected. */
export function regionMemberCaptured( fact: { changed: boolean; wasSelected: boolean } ): boolean {
	return fact.changed || fact.wasSelected;
}

// ---------------------------------------------------------------------------
// Interaction projection
// ---------------------------------------------------------------------------

export function boundSelectableHtml(
	html: string,
	maxBytes: number
): { html: string; bytes: number; truncated: boolean } {
	const bytes = Buffer.byteLength( html );
	if ( bytes <= maxBytes ) return { html, bytes, truncated: false };
	return { html: Buffer.from( html ).subarray( 0, maxBytes ).toString(), bytes, truncated: true };
}

/** Fold one raw record into the interaction-states shape. */
export function selectableInteraction(
	record: RawSelectableRecord,
	maxHtmlBytes: number
): CapturedDialogInteraction {
	const bounded =
		record.region?.html !== undefined ? boundSelectableHtml( record.region.html, maxHtmlBytes ) : undefined;
	const choiceHtml = record.choiceGroup?.transition.html;
	const boundedChoice = choiceHtml !== undefined ? boundSelectableHtml( choiceHtml, maxHtmlBytes ) : undefined;
	return {
		status: record.status,
		kind: record.choiceGroup ? CHOICE_GROUP_KIND : SELECTABLE_SET_KIND,
		trigger: {
			selector: record.trigger.selector,
			tag: record.trigger.tag,
			...( record.trigger.id ? { id: record.trigger.id } : {} ),
			...( record.trigger.role ? { role: record.trigger.role } : {} ),
			ariaHaspopup: '',
			...( record.region?.id ? { ariaControls: record.region.id } : {} ),
			...( record.trigger.label ? { label: record.trigger.label } : {} ),
			dataBindings: {},
		},
		...( bounded && record.region
			? {
					dialog: {
						selector: record.region.selector,
						tag: record.region.tag,
						...( record.region.id ? { id: record.region.id } : {} ),
						...( record.region.role ? { role: record.region.role } : {} ),
						ariaModal: false,
						html: bounded.html,
						htmlBytes: bounded.bytes,
						htmlTruncated: bounded.truncated,
					},
			  }
			: {} ),
		set: record.set,
		...( record.choiceGroup && boundedChoice
			? {
					choiceGroup: {
						group: record.choiceGroup.group,
						choices: record.choiceGroup.choices,
						transition: {
							selectedIndex: record.choiceGroup.transition.selectedIndex,
							selected: record.choiceGroup.transition.selected,
							html: boundedChoice.html,
							htmlBytes: boundedChoice.bytes,
							htmlTruncated: boundedChoice.truncated,
						},
						replay: record.choiceGroup.replay,
						...( record.choiceGroup.replayReason
							? { replayReason: record.choiceGroup.replayReason }
							: {} ),
						restoration: record.choiceGroup.restoration,
						coverage: record.choiceGroup.coverage,
						...( record.choiceGroup.scroller ? { scroller: record.choiceGroup.scroller } : {} ),
						...( record.choiceGroup.effects ? { effects: record.choiceGroup.effects } : {} ),
					},
			  }
			: {} ),
		...( record.error ? { error: record.error } : {} ),
	};
}
