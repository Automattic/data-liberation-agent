/**
 * Stepped flows: a region that asks one step at a time -- a quiz, a wizard, a
 * multi-step form -- and replaces its own controls when the visitor advances.
 *
 * Recognition is behavioural. Answering the region's controls, or answering and
 * pressing a button that does not submit, replaces those controls while the
 * address stays the same, at least twice asking something. Tabs, single
 * choice groups and one-step forms never do that and are not reported.
 *
 * The flow is walked from its first step to its end several times, each walk
 * giving every step another of its answers, on a disposable document
 * (`disposable-probe.ts`): a fresh load is the reset, and no walk can alter the
 * captured page. A submit control is recorded, never pressed; other buttons
 * may send, so requests that write, or whose address carries a typed sample,
 * are not delivered. Which result follows from which answers is a sample of
 * the source's rule, not the rule.
 *
 * `stepped-flow-facts.ts` reads and operates the page; `stepped-flow-decisions.ts`
 * holds the verdicts.
 */
import type { Page } from 'playwright';
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import { orElse } from '../failure-class.js';
import { INTERACTION_UNREPLAYABLE_CODE } from '../static-dialogs.js';
import type { CapturedComponent } from './component-states.js';
import { openDisposableProbe, type RecordBlockedRequest } from './disposable-probe.js';
import { lockMainFrameNavigation } from './probe-guards.js';
import type { CapturedResourceStore } from './resource-capture.js';
import { advanceCandidates, answersFor, flowCoverage, SAMPLE_TEL, SAMPLE_TEXT, stepKey, stepReplaced, variantsOf, type FlowAnswer, type FlowEndKind, type FlowWalk } from './stepped-flow-decisions.js';
import { collectFlowRegions, flowSettled, holdFlowRegion, operateFlowControl, readFlowRegion, survivingFlowRegion, type FlowButton, type FlowControl, type FlowFacts, type ReadFlowArgs } from './stepped-flow-facts.js';

export const STEPPED_FLOW_LIMITS = { regions: 3, steps: 20, walks: 6, htmlBytes: 512 * 1024, driveMs: 28_000, proveMs: 8_000 } as const;
const QUIET_MS = 100;
const SETTLE_MS = 1_500;
/** An answer that advances by itself often shows as chosen first. */
const ADVANCE_MS = 800;
/** Longest wait for a pressed control to replace its step. */
const REPLACE_MS = 1_500;

type StepControl = Omit< FlowControl, 'answered' >;
type StepButton = Pick< FlowButton, 'selector' | 'label' >;

/** `steps[].id` and `ends[].id` name the component states holding their markup. */
export interface SteppedFlowEvidence {
	steps: Array< {
		id: string;
		headings: string[];
		controls: StepControl[];
		/** The control a walk pressed; `enabledByAnswer` when it was unavailable until the step was answered. */
		advance?: StepButton & { enabledByAnswer: boolean };
		/** Choosing an answer advanced this step; it has no separate control. */
		advancesOnAnswer?: true;
		/** The control proven to return to the previous step. */
		back?: StepButton;
	} >;
	/** Observed endings. `reachedBy` lists the answers of each walk, step by step. */
	ends: Array< { id: string; kind: FlowEndKind; submit?: StepButton; reachedBy: string[][][] } >;
	coverage: 'complete' | 'partial';
	limits: { steps: number; walks: number };
	replay: 'unsupported';
}

type Step = SteppedFlowEvidence[ 'steps' ][ number ] & { html: string; buttons: FlowButton[] };
type Outcome = { kind: 'replaced' } | { kind: 'kept'; blocked: boolean } | { kind: 'left' };
/** What a visitor did at one step and what came of it; `by` is what advanced it. */
interface Turn { answers: FlowAnswer[]; answered: FlowFacts; by?: { selector: string; advance?: FlowButton & { enabledByAnswer: boolean } }; outcome: Outcome | { kind: 'submit'; button: FlowButton } | { kind: 'stuck' } }

export async function captureSteppedFlows( page: Page, options: { skip?: string; record?: RecordBlockedRequest; resourceStore?: CapturedResourceStore; maxDriveMs?: number } = {} ): Promise< CapturedComponent[] > {
	await ensurePageHelpers( page );
	const driveMs = Math.min( options.maxDriveMs ?? STEPPED_FLOW_LIMITS.driveMs, STEPPED_FLOW_LIMITS.driveMs ), started = Date.now();
	// No step starts after the deadline; one still running at the bound is cut off.
	const deadline = started + driveMs * 0.9;
	const candidates = await page.evaluate( collectFlowRegions, { ...( options.skip ? { skip: options.skip } : {} ), limit: STEPPED_FLOW_LIMITS.regions } );
	if ( ! candidates.length ) return [];

	let blocked = 0, left = false, unlock = async () => {};
	const { probe, open } = await openDisposableProbe( page, {
		label: 'stepped-flow', purpose: 'stepped-flow-probe', record: options.record, resourceStore: options.resourceStore,
		withhold: request => ! request.isNavigationRequest() && ( request.url().includes( SAMPLE_TEXT ) || request.url().includes( SAMPLE_TEL ) ),
		onBlocked: () => { blocked++; },
	} );
	let expired = false;
	const cutoff = setTimeout( () => { expired = true; void probe.close().catch( orElse( undefined ) ); }, Math.max( 0, started + driveMs - Date.now() ) );
	const read = ( args: ReadFlowArgs ) => probe.evaluate( readFlowRegion, { ...( options.skip ? { skip: options.skip } : {} ), ...args } );
	const settle = () => probe.evaluate( flowSettled, { quietMs: QUIET_MS, maxMs: SETTLE_MS } );
	const address = () => probe.url().split( '#' )[ 0 ];
	const restart = async () => {
		await unlock();
		await open();
		await ensurePageHelpers( probe );
		left = false;
		unlock = await lockMainFrameNavigation( probe, () => { left = true; } );
		await settle();
	};
	const observe = async ( region: string, atRest: FlowFacts, answers: FlowAnswer[], answered?: FlowFacts ): Promise< boolean > => {
		const surviving = await probe.evaluate( survivingFlowRegion );
		const after = surviving && await read( { region: surviving, choiceLists: atRest.choiceLists } );
		return Boolean( after ) && stepReplaced( { atRest, answered, after: after as FlowFacts, answers } );
	};
	const press = async ( button: FlowButton, region: string, atRest: FlowFacts, answers: FlowAnswer[], answered: FlowFacts ): Promise< Outcome > => {
		const from = address(), sent = blocked;
		await probe.evaluate( holdFlowRegion, region );
		await probe.evaluate( operateFlowControl, { selector: button.selector } );
		for ( const until = Date.now() + REPLACE_MS; ; ) {
			await settle();
			if ( left || address() !== from ) return { kind: 'left' };
			if ( await observe( region, atRest, answers, answered ) ) return { kind: 'replaced' };
			if ( Date.now() >= until ) return { kind: 'kept', blocked: blocked > sent };
		}
	};
	/** Answer a step, including questions that an answer reveals, and advance it. */
	const takeStep = async ( atRest: FlowFacts, region: string, variant: number, { previous, back, own = facts => facts, patient }: { previous?: FlowButton; back?: string; own?: ( facts: FlowFacts ) => FlowFacts; /** Wait for the answer to advance the step before pressing anything. */ patient?: boolean } = {} ): Promise< Turn > => {
		const answers: FlowAnswer[] = [], from = address();
		let answered = atRest;
		await probe.evaluate( holdFlowRegion, region );
		const answerAll = async (): Promise< { kind: 'left' } | { kind: 'replaced'; by: string } | undefined > => {
			for ( let round = 0; round < 3; round++ ) {
				const done = new Set( answered.controls.filter( control => answers.some( given => given.selector === control.selector ) ).map( control => control.group ) );
				const next = answersFor( answered.controls.filter( control => ! done.has( control.group ) ), variant );
				if ( ! next.length ) break;
				for ( const { label: _label, ...operation } of next ) await probe.evaluate( operateFlowControl, operation );
				answers.push( ...next );
				for ( const until = Date.now() + ( patient ? ADVANCE_MS : 0 ); ; ) {
					await settle();
					if ( left || address() !== from ) return { kind: 'left' };
					if ( await observe( region, atRest, answers ) ) return { kind: 'replaced', by: next.at( -1 )!.selector };
					if ( Date.now() >= until ) break;
				}
				answered = own( await read( { region, choiceLists: atRest.choiceLists } ) ?? answered );
			}
			return undefined;
		};
		const byAnswer = ( ended: NonNullable< Awaited< ReturnType< typeof answerAll > > > ): Turn =>
			( { answers, answered, ...( ended.kind === 'replaced' ? { by: { selector: ended.by } } : {} ), outcome: { kind: ended.kind } } );
		const early = await answerAll();
		if ( early ) return byAnswer( early );
		const candidates = advanceCandidates( atRest.buttons, answered.buttons, previous, back );
		if ( ! candidates.length ) {
			const button = answered.buttons.find( item => item.submit );
			return { answers, answered, outcome: button ? { kind: 'submit', button } : { kind: 'stuck' } };
		}
		// Only the first step leaves open which button advances; the wrong one may reveal what the right one needs.
		let turn: Turn = { answers, answered, outcome: { kind: 'stuck' } };
		for ( const advance of candidates.slice( 0, previous ? 1 : 2 ) ) {
			turn = { answers, answered, by: { selector: advance.selector, advance }, outcome: await press( advance, region, atRest, answers, answered ) };
			if ( turn.outcome.kind !== 'kept' || turn.outcome.blocked ) break;
			answered = own( await read( { region, choiceLists: atRest.choiceLists } ) ?? answered );
			const late = await answerAll();
			if ( late ) return byAnswer( late );
		}
		return turn;
	};

	/** Whether the document still is as loaded, apart from controls that led nowhere. */
	let fresh = false;
	/** The region a first transition proves, with the controls around it that are the page's own. */
	const prove = async ( candidate: string ) => {
		if ( ! fresh ) await restart();
		const atRest = await read( { region: candidate } );
		if ( ! atRest?.controls.length ) return undefined;
		const { outcome, by } = await takeStep( atRest, candidate, 0, { patient: true } );
		const patient = ! by?.advance;
		fresh = outcome.kind !== 'replaced' && outcome.kind !== 'left';
		if ( outcome.kind !== 'replaced' ) return undefined;
		const region = await probe.evaluate( survivingFlowRegion );
		const next = region && await read( { region, choiceLists: atRest.choiceLists } );
		if ( ! next ) return undefined;
		if ( region === candidate ) return { region, patient, ambient: [] };
		// A wider region can hold controls that belong to the page, not the step.
		const own = new Set( [ ...atRest.controls, ...atRest.buttons ].map( item => item.selector ) );
		await restart();
		const resting = await read( { region } );
		const present = new Set( [ ...resting?.controls ?? [], ...resting?.buttons ?? [] ].map( item => item.selector ) );
		return { region, patient, ambient: [ ...next.controls, ...next.buttons ].map( item => item.selector ).filter( selector => ! own.has( selector ) && present.has( selector ) ) };
	};

	const capture = async ( candidate: string ): Promise< CapturedComponent | undefined > => {
		const proven = await prove( candidate );
		if ( ! proven ) return undefined;
		fresh = false;
		const { region, patient } = proven;
		const without = < T extends { selector: string } >( items: T[] ) => items.filter( item => ! proven.ambient.includes( item.selector ) );
		const own = ( facts: FlowFacts ): FlowFacts => ( { ...facts, controls: without( facts.controls ), buttons: without( facts.buttons ) } );
		const steps = new Map< string, Step >();
		const ends = new Map< string, SteppedFlowEvidence[ 'ends' ][ number ] & { html: string } >();
		const edges = new Map< string, CapturedComponent[ 'transitions' ][ number ] >();
		const walks: FlowWalk[] = [];
		let back: string | undefined;
		let truncated = false;
		const markup = ( html: string ) => {
			if ( Buffer.byteLength( html ) <= STEPPED_FLOW_LIMITS.htmlBytes ) return html;
			truncated = true;
			return '';
		};

		const walk = async ( variant: number ): Promise< void > => {
			const trail: FlowWalk = { steps: [], answers: [] };
			const seen = new Set< string >();
			let previous: { step: Step; by: NonNullable< Turn[ 'by' ] >; choiceLists: string[] } | undefined;
			const finish = ( kind: FlowEndKind, key: string, html = '', submit?: FlowButton ) => {
				const end = ends.get( key ) ?? { id: `end-${ ends.size + 1 }`, kind, html, ...( submit ? { submit: { selector: submit.selector, label: submit.label } } : {} ), reachedBy: [] };
				end.reachedBy.push( trail.answers );
				ends.set( key, end );
				trail.end = { kind, key };
				if ( previous && kind === 'screen' ) edges.set( `${ previous.step.id } ${ end.id }`, { from: previous.step.id, to: end.id, trigger: { selector: previous.by.selector, action: 'click' } } );
			};
			walks.push( trail );
			try {
				await restart();
				for ( ;; ) {
					if ( Date.now() >= deadline ) { trail.stopped = 'the time bound ended the walk'; break; }
					const raw = await read( { region, withHtml: true, ...( previous ? { choiceLists: previous.choiceLists } : {} ) } );
					if ( ! raw ) { trail.stopped = 'the flow region disappeared'; break; }
					const atRest = own( raw );
					// A step without a question still offers the control that advanced the last one.
					if ( ! atRest.controls.length && ! atRest.buttons.some( button => button.enabled && button.label === previous?.by.advance?.label ) ) { finish( 'screen', atRest.text, markup( raw.html ) ); break; }
					const key = stepKey( atRest );
					if ( seen.has( atRest.text + key ) ) { trail.stopped = 'the flow returned to an earlier step'; break; }
					if ( trail.steps.length >= STEPPED_FLOW_LIMITS.steps ) { trail.stopped = `more than ${ STEPPED_FLOW_LIMITS.steps } steps`; break; }
					seen.add( atRest.text + key );
					const step: Step = steps.get( key ) ?? { id: `step-${ steps.size + 1 }`, headings: atRest.headings, controls: atRest.controls.map( ( { answered: _answered, ...control } ) => control ), html: markup( raw.html ), buttons: atRest.buttons };
					steps.set( key, step );
					if ( previous ) edges.set( `${ previous.step.id } ${ step.id }`, { from: previous.step.id, to: step.id, trigger: { selector: previous.by.selector, action: 'click' } } );
					trail.steps.push( key );
					const { answers, by, outcome } = await takeStep( atRest, region, variant, { previous: previous?.by.advance, back, own, patient } );
					trail.answers.push( answers.map( item => item.fill === undefined ? item.label : `${ item.label }: ${ item.fill }` ) );
					if ( by?.advance ) step.advance ??= { selector: by.selector, label: by.advance.label, enabledByAnswer: by.advance.enabledByAnswer };
					else if ( by ) step.advancesOnAnswer = true;
					if ( outcome.kind === 'replaced' ) { previous = { step, by: by!, choiceLists: atRest.choiceLists }; continue; }
					if ( outcome.kind === 'submit' ) finish( 'submit', `submit ${ outcome.button.selector }`, '', outcome.button );
					else if ( outcome.kind === 'left' ) finish( 'navigation', `navigation ${ step.id }` );
					else if ( outcome.kind === 'stuck' ) trail.stopped = `${ step.id } offered no control to advance with`;
					else if ( outcome.blocked ) finish( 'submit', `submit ${ by!.selector }`, '', by!.advance );
					else trail.stopped = `${ step.id } did not advance when answered`;
					break;
				}
			} catch ( error ) {
				if ( ! expired ) throw error; // failure-class: operational
				trail.stopped = 'the time bound ended the walk';
			}
		};

		await walk( 0 );
		if ( new Set( walks[ 0 ]!.steps ).size < 2 ) return undefined;
		const [ first, second ] = walks[ 0 ]!.steps.map( key => steps.get( key )! ) as [ Step, Step ];
		const findBack = async () => {
			for ( const button of second.buttons.filter( item => item.enabled && ! item.submit && item.label !== second.advance?.label ).slice( 0, 2 ) ) {
				if ( back || Date.now() >= deadline ) break;
				await restart();
				const start = await read( { region } );
				if ( ! start || ( await takeStep( own( start ), region, 0, { own, patient } ) ).outcome.kind !== 'replaced' ) break;
				await probe.evaluate( operateFlowControl, { selector: button.selector } );
				await settle();
				const returned = await read( { region, choiceLists: start.choiceLists } );
				if ( returned && stepKey( own( returned ) ) === walks[ 0 ]!.steps[ 0 ] ) back = button.label;
			}
		};
		await findBack().catch( error => {
			if ( ! expired ) throw error; // failure-class: operational
		} );
		const needed = () => Math.max( ...[ ...steps.values() ].map( step => variantsOf( step.controls.map( control => ( { ...control, answered: false } ) ) ) ) );
		// The most different answers first, in case time runs out.
		const last = needed() - 1;
		for ( const variant of [ last, ...Array.from( { length: Math.max( 0, last - 1 ) }, ( _, index ) => index + 1 ) ] ) {
			if ( variant < 1 || walks.length >= STEPPED_FLOW_LIMITS.walks || Date.now() >= deadline ) break;
			await walk( variant );
		}
		let { coverage, reason } = flowCoverage( walks, needed() );
		if ( coverage === 'complete' && truncated ) { coverage = 'partial'; reason = 'a step exceeded the markup bound'; }
		return {
			selector: region, kind: 'stepped-flow', initial: first.id,
			states: [ ...steps.values(), ...[ ...ends.values() ].filter( end => end.kind === 'screen' ) ].map( ( { id, html } ) => ( { id, html } ) ),
			transitions: [ ...edges.values() ],
			status: coverage === 'complete' ? 'captured' : 'partial',
			...( reason ? { reason } : {} ),
			steppedFlow: {
				steps: [ ...steps.values() ].map( ( { html: _html, buttons, ...step } ) => {
					const returns = step === first ? undefined : buttons.find( button => button.enabled && button.label === back );
					return { ...step, ...( returns ? { back: { selector: returns.selector, label: returns.label } } : {} ) };
				} ),
				ends: [ ...ends.values() ].map( ( { html: _html, ...end } ) => end ),
				coverage, limits: { steps: STEPPED_FLOW_LIMITS.steps, walks: STEPPED_FLOW_LIMITS.walks }, replay: 'unsupported',
			},
		};
	};

	const flows: CapturedComponent[] = [];
	try {
		const proveUntil = Date.now() + STEPPED_FLOW_LIMITS.proveMs;
		for ( const candidate of candidates ) {
			if ( Date.now() >= Math.min( deadline, proveUntil ) ) break;
			const flow = await capture( candidate );
			if ( flow && ! flows.some( known => known.selector === flow.selector ) ) flows.push( flow );
		}
	} catch ( error ) {
		if ( ! expired ) throw error; // failure-class: operational
	} finally {
		clearTimeout( cutoff );
		await probe.close().catch( orElse( undefined ) );
	}
	return flows;
}

/** Selectors of the controls a flow shows at rest: its own, not separate choice groups or searches. */
export function steppedFlowControls( components: readonly CapturedComponent[] ): string[] {
	return components.flatMap( component => {
		const step = component.steppedFlow?.steps[ 0 ];
		return step ? [ ...step.controls, ...( step.advance ? [ step.advance ] : [] ) ].flatMap( ( { selector } ) => [ selector, `${ selector } *` ] ) : [];
	} );
}

/** The copy holds a flow's first step as markup; nothing advances it. */
export function steppedFlowLoss( component: CapturedComponent ): { code: typeof INTERACTION_UNREPLAYABLE_CODE; reason: string; severity: 'warning' } {
	const { steps, ends, coverage } = component.steppedFlow!;
	return {
		code: INTERACTION_UNREPLAYABLE_CODE, severity: 'warning',
		reason: `stepped flow ${ component.selector } (${ steps.length } steps, ${ ends.length } observed endings, ${ coverage } coverage${ component.reason ? `: ${ component.reason }` : '' }) ships as its static first step`,
	};
}
