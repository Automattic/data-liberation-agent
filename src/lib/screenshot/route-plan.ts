/**
 * Route planning phases, run before a route opens a capture context:
 *
 *   claimRoute         slug, artifact plan, resume entry
 *   decideRouteDevice  the route's device mode under the site decision
 *   planRouteProfiles  which profiles the route captures, and which reuse saved artifacts
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupPolicy } from '../source-cleanup.js';
import { slugify } from '../url/index.js';
import { announce } from './capture-log.js';
import { publicCaptureProfile, resolveReferenceWidths, savedProfileStands, validateCaptureProfile, type CaptureProfile } from './capture-profiles.js';
import type { CaptureRun } from './capture-run.js';
import { checkRouteDeviceMode } from './device-mode-probe.js';
import { MIDDLE_PROFILE_ID, middleLayoutSampleWidth, type RouteDeviceDecision } from './device-mode.js';
import { decideResponsiveStrategy } from '../responsive-strategy/decisions.js';
import type { FailureEntry, ManifestEntry } from './manifest-queue.js';
import { planArtifacts, planDocumentArtifacts, type ArtifactPlan, type CapturePlan } from './output-layout.js';
import type { Viewport } from './types.js';
import type { ExpectedPlayers, PlayerSwaps } from './player-swap.js';

export interface RouteClaim {
	url: string;
	/** A checkpoint pass: reuse saved artifacts, never load the source. */
	reuseOnly: boolean;
	startedAt: number;
	slug: string;
	/** The route's entry from an earlier run, when resuming. */
	existing?: ManifestEntry;
	/** The route samples the site-analysis aggregate. */
	shouldAnalyze: boolean;
	plan: CapturePlan;
}

export interface RouteDevice {
	decision?: RouteDeviceDecision;
	/** Wall time of this route's own device check, attributed to its desktop profile. */
	checkMs?: number;
}

export interface RouteProfiles {
	/** Profiles in capture order; additional profiles join once the desktop document exists. */
	profiles: Viewport[];
	/** A resumed run that reuses the desktop document instead of loading it. */
	reusedDesktop: boolean;
	/** A prior run's phone redirect that still stands while the desktop document does. */
	reusedPhoneSentTo?: string;
	/** The artifact plan of one profile. */
	planFor( profile: Viewport ): ArtifactPlan;
	/** Add the adapter's additional profiles declared from the desktop document; once per route. */
	declareAdditional( html: string ): void;
	readonly additionalDeclared: boolean;
}

/** The route's per-capture state while its profiles run. */
export interface RouteCapture {
	claim: RouteClaim;
	device: RouteDevice;
	profiles: RouteProfiles;
	entry: ManifestEntry;
	failures: FailureEntry[];
	/** Profiles merged into `entry`: complete evidence the per-route deadline keeps. */
	merged: Set< string >;
	/** Player swaps seen by each built-in profile, by profile id. */
	playerSwaps: Map< string, PlayerSwaps >;
	/** Set once a page swapped a still for a video: every later pass of the route waits for it. */
	expectedPlayers?: ExpectedPlayers;
}

export const capturedAt = (): string => new Date().toISOString();

export async function claimRoute( run: CaptureRun, url: string, reuseOnly: boolean, startedAt: number ): Promise< RouteClaim | undefined > {
	const { manifest, aggregateAlreadyFresh } = run.artifacts;
	const { outputDir, force } = run.config.run;
	const base = slugify( url );
	// On resume the URL may already have an entry — reuse its slug so the
	// existing-artifact check hits the same files we wrote last run. Only
	// claim a new slug for first-time URLs.
	const existing = manifest.getEntry( url );
	if ( reuseOnly && ! existing ) return undefined;
	const slug = existing ? existing.slug : await manifest.claimSlug( base );
	// A document beside an alias is an ambiguous earlier outcome (a run whose
	// profiles disagreed, or a route that began redirecting): recapture it.
	const ambiguousDocument = Boolean( existing?.html && existing.redirectedTo );
	const plan = planArtifacts( {
		slug,
		outputDir,
		// Interrupted captures can leave files without the manifest needed to export them.
		force: force || ambiguousDocument || ! existing?.html || JSON.stringify(existing.cleanup?.policy) !== JSON.stringify(run.config.page.cleanupPolicy ?? cleanupPolicy()),
		captureImages: run.config.profile.captureImages,
	} );
	const shouldAnalyze = url === run.inventory.representativeAnalysisUrl && ! aggregateAlreadyFresh;
	const desktopPlan = shouldAnalyze ? { ...plan.desktop, needsLoad: true } : plan.desktop;
	return { url, reuseOnly, startedAt, slug, existing, shouldAnalyze, plan: { ...plan, desktop: desktopPlan } };
}

/**
 * Decide before capture opens its context: the check's comparison pair must
 * not compete with capture's own loads (#1155). Undefined when a checkpoint
 * pass would have to check the route, which only a full pass does.
 */
export async function decideRouteDevice( run: CaptureRun, claim: RouteClaim ): Promise< RouteDevice | undefined > {
	const { deviceMode, reflowViewports, routeComparison, routeDecisions } = run.site;
	const { url, existing, reuseOnly } = claim;
	const { force } = run.config.run;
	// Preserve the site-level UA document evidence for export even when
	// dual capture skips per-route comparison.
	let decision: RouteDeviceDecision | undefined = deviceMode?.mode === 'dual' && deviceMode.serverHtml === 'different'
		? { mode: deviceMode.mode, reason: deviceMode.reason, serverHtml: deviceMode.serverHtml }
		: undefined;
	let checkMs: number | undefined;
	if ( reflowViewports ) {
		if ( ! force && existing?.deviceMode ) decision = existing.deviceMode;
		else if ( reuseOnly ) return undefined;
		else if ( routeComparison ) {
			const checkStartedAt = Date.now();
			decision = await checkRouteDeviceMode( { ...routeComparison, browser: run.browser.current, url } );
			checkMs = Date.now() - checkStartedAt;
		}
		else decision = { mode: 'reflow-only', reason: 'reflow-only capture was requested' };
		if ( decision ) routeDecisions.push( { url, ...decision } );
		if ( decision?.mode === 'dual' ) {
			announce( run.config.run.server, `[device-mode] ${ url } dual${ decision.checkMs === undefined ? '' : ` (check ${ decision.checkMs }ms)` }: ${ decision.reason }` );
		}
	}
	return { decision, checkMs };
}

export function planRouteProfiles( run: CaptureRun, claim: RouteClaim, device: RouteDevice ): RouteProfiles {
	const { url, slug, existing, plan } = claim;
	const { outputDir, force } = run.config.run;
	const { referenceWidths, additionalProfiles } = run.config.site;
	const { captureImages, incompleteSavedProfile } = run.config.profile;
	const { declareSourceProfile, withdrawSourceProfile } = run.config.evidence;
	const routeViewports = device.decision?.mode === 'reflow-only' ? run.site.reflowViewports! : run.profiles.viewports;
	// A reflow route's desktop document also freezes the phone-width reference cell.
	const onlyDocument = device.decision?.mode === 'reflow-only';
	const planned = ( profile: CaptureProfile ): Viewport => ( { ...publicCaptureProfile( profile ), referenceWidths: resolveReferenceWidths( profile, referenceWidths, onlyDocument ) } );
	const profiles: Viewport[] = routeViewports.map( planned );
	// A dual route whose source renders a bounded third layout between its
	// phone and desktop documents captures that layout too: one desktop-identity
	// viewport inside the range, assembled as the middle document (#1379).
	const middleWidth = middleLayoutSampleWidth( device.decision?.middleLayout );
	const { desktopProfile } = run.profiles;
	const middle = decideResponsiveStrategy( 'middleCapture', { mode: device.decision?.mode, sampleWidth: middleWidth, desktopProfile: Boolean( desktopProfile ), mobileProfile: profiles.some( profile => profile.id === 'mobile' ) } );
	if ( middle.strategy === 'middle-document' ) {
		profiles.push( { ...publicCaptureProfile( desktopProfile! ), id: MIDDLE_PROFILE_ID, width: middleWidth!, referenceWidths: [ middleWidth! ] } );
	}
	let additionalDeclared = false;
	const declareAdditional = ( html: string ): void => {
		if ( additionalDeclared ) return;
		additionalDeclared = true;
		for ( const profile of additionalProfiles?.( html ) ?? [] ) {
			validateCaptureProfile( profile );
			// failure-class: programmer
			if ( profiles.some( other => other.id === profile.id ) ) throw new Error( `Duplicate source capture profile: ${ profile.id }` );
			profiles.push( planned( profile ) );
		}
	};
	if ( ! force && existing?.html && existsSync( join( outputDir, existing.html ) ) ) declareAdditional( readFileSync( join( outputDir, existing.html ), 'utf8' ) );
	const repairProfile = ( profile: Viewport, saved: ArtifactPlan, htmlPath: string, recapture: () => ArtifactPlan ): ArtifactPlan =>
		! saved.captureHtml && ! saved.captureMobileHtml && incompleteSavedProfile?.( url, profile, htmlPath ) ? recapture() : saved;
	const desktop = profiles.find( profile => profile.id === 'desktop' );
	const mobile = profiles.find( profile => profile.id === 'mobile' );
	const forcedPlan = () => planArtifacts( { outputDir, slug, force: true, captureImages } );
	if ( desktop ) plan.desktop = repairProfile( desktop, plan.desktop, plan.desktop.paths.html, () => forcedPlan().desktop );
	if ( mobile ) plan.mobile = repairProfile( mobile, plan.mobile, plan.mobile.paths.htmlMobile, () => forcedPlan().mobile );
	const reusedDesktop = ! force && ! plan.desktop.needsLoad && Boolean( existing?.html ) && ! existing?.redirectedTo;
	// A prior run found the phone identity sent to a separate mobile site;
	// while that desktop document stands, the phone identity is not reloaded.
	const reusedPhoneSentTo = reusedDesktop ? existing?.phoneSentTo : undefined;
	const mobilePlan = reusedPhoneSentTo ? { ...plan.mobile, needsLoad: false } : plan.mobile;
	const additionalPlans = new Map<string, ArtifactPlan>();
	const additionalPlan = ( profile: Viewport ): ArtifactPlan => {
		const planned = additionalPlans.get( profile.id );
		if ( planned ) return planned;
		const planDocument = ( forced: boolean ) => planDocumentArtifacts( { outputDir, slug, id: profile.id, captureImages, force: forced } );
		const saved = planDocument( force || ! existing?.profiles?.[ profile.id ]?.html || ! savedProfileStands( existing.profiles[ profile.id ]!.recipe, profile ) );
		const repaired = repairProfile( profile, saved, saved.paths.html, () => planDocument( true ) );
		additionalPlans.set( profile.id, repaired );
		return repaired;
	};
	const planFor = ( profile: Viewport ): ArtifactPlan => profile.id === 'desktop' ? plan.desktop : profile.id === 'mobile' ? mobilePlan : additionalPlan( profile );
	for ( const profile of profiles ) declareSourceProfile?.( url, profile );
	if ( reusedPhoneSentTo ) withdrawSourceProfile?.( url, 'mobile' );
	return {
		profiles, reusedDesktop, reusedPhoneSentTo, planFor, declareAdditional,
		get additionalDeclared() { return additionalDeclared; },
	};
}
