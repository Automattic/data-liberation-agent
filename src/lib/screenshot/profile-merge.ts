/**
 * Merge phase: fold one completed profile pass into its route's manifest entry.
 */
import { sendLog } from './capture-log.js';
import { PHONE_REDIRECT_DESKTOP_ONLY, profileRedirectMerge } from './document-integrity.js';
import type { ScrollStatesReport } from './scroll-state-capture.js';
import { MOBILE_DOCUMENT_CLASS } from '../responsive-assembly.js';
import { hasPromotableInteractionEvidence, mergeInteractionReports } from './interaction-report-merge.js';
import type { ManifestEntry } from './manifest-queue.js';
import type { RouteCapture } from './route-plan.js';
import type { CaptureLogSink, RouteEvidenceConfig, Viewport } from './types.js';

/** Toggles one route may report; the importer refuses a longer list. */
const MAX_TOGGLES_PER_ROUTE = 8;

/**
 * A route served as one document keeps the first pass that saw its chrome
 * change. A separate phone document has its own chrome, so its toggles are
 * added, each naming the document it belongs to.
 */
export function mergeScrollStates( previous: ScrollStatesReport | undefined, latest: ScrollStatesReport | undefined, phoneDocument: boolean ): ScrollStatesReport | undefined {
	if ( ! latest?.toggles.length ) return previous ?? latest;
	if ( ! phoneDocument ) return previous?.toggles.length ? previous : latest;
	const phone = latest.toggles.map( ( toggle ) => ( { ...toggle, target: { ...toggle.target, documentScopeClass: MOBILE_DOCUMENT_CLASS } } ) );
	return { ...( previous?.toggles.length ? previous : latest ), toggles: [ ...( previous?.toggles ?? [] ), ...phone ].slice( 0, MAX_TOGGLES_PER_ROUTE ) };
}

export interface ProfileMergeContext {
	server: CaptureLogSink | undefined;
	withdrawSourceProfile: RouteEvidenceConfig['withdrawSourceProfile'];
}

/** Merge `profileEntry` into the route's entry. True when its redirect alias disagrees with an earlier profile's. */
export function mergeProfile( route: RouteCapture, viewport: Viewport, profileEntry: ManifestEntry, additional: boolean, context: ProfileMergeContext ): boolean {
	const { entry } = route;
	const previousOutcomes = entry.sourceOutcomes ?? [];
	const redirectMerge = profileRedirectMerge( viewport.id, {
		redirectedTo: profileEntry.redirectedTo,
		local: Boolean( profileEntry.html || profileEntry.mobileHtml ),
		external: Boolean( profileEntry.sourceOutcomes?.length ),
	}, {
		redirectedTo: entry.redirectedTo,
		local: Boolean( entry.html || entry.mobileHtml ),
		// A resumed run reuses the desktop document without merging a pass.
		desktopLocal: Boolean( entry.html ) || ( route.profiles.reusedDesktop && ! entry.redirectedTo ),
		external: Boolean( previousOutcomes.length ),
	} );
	if ( redirectMerge === 'phone-only' ) {
		dropPhoneDocument( route, viewport, profileEntry, context );
		return false;
	}
	mergeProfileArtifacts( route, viewport, profileEntry, additional, previousOutcomes );
	return redirectMerge === 'disagree';
}

/**
 * The route keeps its desktop document; the phone identity's destination is
 * a separate mobile site, not this route's alias. No phone profile, document
 * or reference cell remains, so nothing downstream mistakes the route for one
 * with a phone document.
 */
function dropPhoneDocument( route: RouteCapture, viewport: Viewport, profileEntry: ManifestEntry, context: ProfileMergeContext ): void {
	const { entry } = route;
	const { url } = route.claim;
	entry.phoneSentTo = profileEntry.redirectedTo;
	sendLog( context.server, `[${ PHONE_REDIRECT_DESKTOP_ONLY }] ${ url } (${ viewport.id }): the phone identity is sent to ${ entry.phoneSentTo } while desktop renders this route; captured at desktop only` );
	// Written as undefined so the manifest merge drops an earlier run's phone artifacts.
	entry.mobileHtml = undefined; entry.mobile = undefined; entry.mobileScrolled = undefined; entry.fluidMobile = undefined;
	if ( entry.profiles ) delete entry.profiles.mobile;
	if ( entry.documents ) delete entry.documents.mobile;
	context.withdrawSourceProfile?.( url, viewport.id );
}

function mergeProfileArtifacts( route: RouteCapture, viewport: Viewport, profileEntry: ManifestEntry, additional: boolean, previousOutcomes: NonNullable< ManifestEntry['sourceOutcomes'] > ): void {
	const { entry } = route;
	const previousInteractions = entry.interactions;
	const previousCleanup = entry.cleanup;
	const previousDocuments = entry.documents;
	const previousNativeViewTimelines = entry.nativeViewTimelines;
	const previousScriptedLinks = entry.scriptedLinks;
	const previousScrollStates = entry.scrollStates;
	const previousBlockLosses = entry.blockLosses ?? [];
	const sourceDeadFragments = { ...entry.sourceDeadFragments, ...profileEntry.sourceDeadFragments };
	const profileRecord = profileEntry.profiles?.[ viewport.id ];
	const { profiles: _profiles, ...passEntry } = profileEntry;
	if ( viewport.id === 'desktop' ) Object.assign( entry, passEntry );
	else if ( viewport.id === 'mobile' ) {
		if ( profileEntry.mobile ) entry.mobile = profileEntry.mobile;
		if ( profileEntry.mobileScrolled ) entry.mobileScrolled = profileEntry.mobileScrolled;
		if ( profileEntry.mobileHtml ) entry.mobileHtml = profileEntry.mobileHtml;
		if ( profileEntry.redirectedTo ) entry.redirectedTo = profileEntry.redirectedTo;
		if ( profileEntry.fluidMobile ) entry.fluidMobile = profileEntry.fluidMobile;
	}
	if ( viewport.id !== 'desktop' && profileEntry.sourceOutcomes?.length ) entry.sourceOutcomes = [ ...previousOutcomes, ...profileEntry.sourceOutcomes ];
	entry.sourceDeadFragments = sourceDeadFragments;
	entry.documents = { ...previousDocuments, ...profileEntry.documents };
	const blockLosses = [ ...previousBlockLosses, ...( profileEntry.blockLosses ?? [] ) ];
	entry.blockLosses = blockLosses.length ? blockLosses : undefined;
	if ( ! additional && profileEntry.nativeViewTimelines ) entry.nativeViewTimelines = { ...previousNativeViewTimelines, ...profileEntry.nativeViewTimelines };
	// Each profile's document is lowered with its own observations.
	entry.scriptedLinks = previousScriptedLinks || profileEntry.scriptedLinks ? { ...previousScriptedLinks, ...profileEntry.scriptedLinks } : undefined;
	if ( ! additional ) {
		const latest = profileEntry.interactions;
		const accepted = latest && hasPromotableInteractionEvidence( previousInteractions, latest );
		// A dual route's phone pass explored a different document.
		const keepPrevious = viewport.id === 'mobile' && route.device.decision?.mode === 'dual';
		entry.interactions = accepted ? mergeInteractionReports( previousInteractions, latest, { keepPrevious } ) : previousInteractions;
	}
	if ( ! additional ) entry.scrollStates = mergeScrollStates( previousScrollStates, profileEntry.scrollStates, viewport.id === 'mobile' && route.device.decision?.mode === 'dual' );
	if ( profileEntry.cleanup ) entry.cleanup = { policy: profileEntry.cleanup.policy, reports: [ ...( previousCleanup?.reports ?? [] ), ...profileEntry.cleanup.reports ] };
	if ( profileRecord ) entry.profiles![ viewport.id ] = profileRecord;
}
