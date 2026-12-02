// src/lib/screenshot/layout-geometry-capture.ts
//
// Layout-geometry capture: which single-child wrappers a portable document
// could drop without moving any box. The page work is in
// layout-geometry-facts.ts (structural reads, the real wrapper removal and
// identity marks) and every decision is in layout-geometry-decisions.ts; this
// driver runs them in order, deciding in Node between evaluates.
//
// The facts module holds the wrapper list on one in-page probe and writes the
// `data-blocks-engine-capture-geometry-id` marks. The decisions module owns
// eligibility, the removal verdict, identities and omission counts
// (browser-free table test). Removals run in batches no larger than the
// observations still allowed, so no wrapper moves that a one-at-a-time pass
// would not move. `layout-geometry-realm.test.ts` runs it through the probe
// realm.

import type { JSHandle, Page } from 'playwright';
import { orElse } from '../failure-class.js';
import {
	foldGeometryOmissions,
	GEOMETRY_OBSERVATION_LIMIT,
	geometryIdentities,
	geometrySimulationVerdict,
	geometryWrapperVerdict,
	runtimeReferencesGeometryIdentity,
	withGeometryMarks,
	type GeometryOmission,
	type GeometrySimulationFact,
	type GeometryWrapperFact,
} from './layout-geometry-decisions.js';
import {
	createLayoutGeometryProbe,
	markLayoutGeometryIdentities,
	readLayoutGeometryContext,
	readLayoutGeometryWrappers,
	settleLayoutGeometryFrames,
	simulateLayoutGeometryRemovals,
	type LayoutGeometryProbe,
} from './layout-geometry-facts.js';
import type { GeometryCapture } from './layout-geometry-proof.js';
import type { Viewport } from './types.js';
import { LAYOUT_GEOMETRY_CAPTURE_SCHEMA } from '../diagnostics/schemas.js';

/** Wrappers whose structure is read per evaluate. */
const WRAPPER_READ_BATCH = 128;

interface PendingRemoval {
	index: number;
	/** Position of this wrapper's verdict, filled once its removal is measured. */
	slot: number;
	targetIndex: number;
}

/**
 * Measure each eligible wrapper's real removal in the live page, in document
 * order, and mark the reductions that kept every box. Removals are measured
 * in batches no larger than the observations still allowed, so no wrapper is
 * moved that a one-at-a-time pass would not have moved.
 */
export async function captureLayoutGeometry( page: Page, viewport: Viewport ): Promise<GeometryCapture> {
	const probe = ( await page.evaluateHandle( createLayoutGeometryProbe ) ) as JSHandle<LayoutGeometryProbe>;
	try {
		const context: Partial<Awaited<ReturnType<typeof readLayoutGeometryContext>>> | undefined = await probe.evaluate( readLayoutGeometryContext );
		const wrapperCount = Number.isInteger( context?.wrapperCount ) ? context!.wrapperCount! : 0;
		const runtimeSources = Array.isArray( context?.runtimeSources ) ? context.runtimeSources : [];
		const decide = { runtimeSources, atomicMove: context?.atomicMove === true };
		// Only a script naming the identity attribute lets an earlier mark change a later verdict.
		const marksDecide = runtimeReferencesGeometryIdentity( runtimeSources );
		const verdicts: Array<GeometryOmission | undefined> = [];
		const observations: GeometryCapture['observations'] = [];
		const marked = new Map<number, string[]>();
		let pending: PendingRemoval[] = [];
		const flush = async () => {
			if ( ! pending.length ) return;
			const batch = pending;
			pending = [];
			const facts: GeometrySimulationFact[] = await probe.evaluate( simulateLayoutGeometryRemovals, batch.map( ( item ) => item.index ) );
			const marks: Array<{ index: number; wrapperIdentity: string; targetIdentity: string }> = [];
			batch.forEach( ( item, position ) => {
				const verdict = geometrySimulationVerdict( facts[ position ] ?? { stale: true } );
				if ( 'omission' in verdict ) {
					verdicts[ item.slot ] = verdict.omission;
					return;
				}
				const identities = geometryIdentities( viewport.id, observations.length );
				observations.push( { ...identities, viewport: viewport.width, ...verdict.kept } );
				marks.push( { index: item.index, ...identities } );
				if ( item.targetIndex >= 0 ) marked.set( item.targetIndex, [ ...( marked.get( item.targetIndex ) ?? [] ), identities.targetIdentity ] );
			} );
			if ( marks.length ) await probe.evaluate( markLayoutGeometryIdentities, marks );
		};
		scan: for ( let from = 0; from < wrapperCount; from += WRAPPER_READ_BATCH ) {
			const facts: GeometryWrapperFact[] | undefined = await probe.evaluate( readLayoutGeometryWrappers, { from, count: WRAPPER_READ_BATCH } );
			if ( ! Array.isArray( facts ) ) break;
			for ( const [ offset, fact ] of facts.entries() ) {
				const index = from + offset;
				if ( marksDecide && pending.some( ( item ) => item.targetIndex === index ) ) await flush();
				if ( observations.length >= GEOMETRY_OBSERVATION_LIMIT ) {
					verdicts.push( 'candidate_limit' );
					break scan;
				}
				const verdict = geometryWrapperVerdict( { ...fact, attributes: withGeometryMarks( fact.attributes, marked.get( index ) ) }, decide );
				verdicts.push( verdict === 'simulate' ? undefined : verdict );
				if ( verdict !== 'simulate' ) continue;
				pending.push( { index, slot: verdicts.length - 1, targetIndex: fact.targetIndex } );
				if ( pending.length >= GEOMETRY_OBSERVATION_LIMIT - observations.length ) await flush();
			}
		}
		await flush();
		await page.evaluate( settleLayoutGeometryFrames );
		return { schema: LAYOUT_GEOMETRY_CAPTURE_SCHEMA, observations, omissions: foldGeometryOmissions( verdicts ) };
	} finally {
		await probe.dispose().catch( orElse( undefined ) );
	}
}
