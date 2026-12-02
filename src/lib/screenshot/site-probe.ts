/**
 * Site probe: the decisions the entrypoint makes once for every route.
 *
 *   device mode   whether routes need their own phone document (device-mode.ts)
 *   shared chrome the entrypoint's header/nav/footer states, reused by matching routes (chrome-reuse.ts)
 */
import { sourceContextOptions } from '../browser-kit/index.js';
import { probeDeviceMode, type DeviceComparisonArgs } from './device-mode-probe.js';
import { RouteDeviceEvidence, type DeviceModeDecision, type RouteDeviceDecision } from './device-mode.js';
import { probeSharedChrome, type SharedChromeProbe, type SharedChromeRouteDecision } from './chrome-reuse.js';
import { announce } from './capture-log.js';
import type { OpenCaptureRun } from './capture-run.js';
import type { CapturedDialogInteraction, InteractionStatesReport } from './interaction-capture.js';
import type { Viewport } from './types.js';

export type RouteComparison = Omit< DeviceComparisonArgs, 'browser' | 'url' >;

export interface SiteDecisions {
	deviceMode?: DeviceModeDecision;
	/** Desktop-only profiles for a reflow route; undefined when every route is dual. */
	reflowViewports?: Viewport[];
	/** The per-route phone check under an `auto` reflow-only site. */
	routeComparison?: RouteComparison;
	routeDecisions: Array< { url: string } & RouteDeviceDecision >;
	/** Phone-only control states the device-mode probe found, until a route takes them. */
	phoneInteractions?: { url: string; report: InteractionStatesReport };
	sharedChrome: SharedChromeProbes;
}

/** Entrypoint device-mode decision, and the probe pages' shared-chrome evidence. */
interface DeviceModeProbe {
	deviceMode?: DeviceModeDecision;
	reflowViewports?: Viewport[];
	routeComparison?: RouteComparison;
	phoneInteractions?: { url: string; report: InteractionStatesReport };
}

export async function probeSite( run: OpenCaptureRun ): Promise< SiteDecisions > {
	const sharedChrome = new SharedChromeProbes( run );
	const device = await probeSiteDeviceMode( run, sharedChrome );
	sharedChrome.profiles = device.reflowViewports ?? run.profiles.viewports;
	if ( sharedChrome.eager ) await sharedChrome.ensure();
	return { ...device, routeDecisions: [], sharedChrome };
}

/**
 * The entrypoint gates the site before any route (device-mode.ts). Under a
 * reflow-only site each route is then captured at desktop only unless its
 * own cheap phone check finds a different document.
 */
async function probeSiteDeviceMode( run: OpenCaptureRun, sharedChrome: SharedChromeProbes ): Promise< DeviceModeProbe > {
	const { site, page, source, run: runConfig } = run.config;
	const { desktopProfile, phoneProfile, viewports } = run.profiles;
	const { entrypoint, entryUrl, routeDiagnostics } = run.inventory;
	if ( site.viewports || ! desktopProfile || ! phoneProfile || ! entrypoint ) return {};
	const browser = run.browser.current;
	const sessionContext = await sourceContextOptions( browser, entryUrl, { publicUrlsOnly: source.publicUrlsOnly, governors: source.governors } );
	const requested = site.deviceMode ?? 'dual';
	const comparison: RouteComparison = {
		sourceTelemetry: source.sourceTelemetry,
		resourceStore: run.artifacts.resourceStore,
		deviceEvidence: new RouteDeviceEvidence(),
		identityHeaders: {},
		desktop: run.profiles.contextOptions( desktopProfile, sessionContext ),
		phone: run.profiles.contextOptions( phoneProfile, sessionContext ),
		governors: source.governors, publicUrlsOnly: source.publicUrlsOnly, routeScope: source.routeScope,
		cleanupPolicy: page.cleanupPolicy, removeSelectors: page.removeSelectors, prepareCapture: page.prepareCapture, initScript: page.initScript,
		telemetryRequest: page.telemetryRequest,
	};
	const probed = await probeDeviceMode( {
		...comparison, probeDiagnostic: diagnostic => routeDiagnostics.push( { ...diagnostic, url: entrypoint } ), browser, url: entrypoint, requested, canonicalizeHtml: page.canonicalizeHtml, sharedChrome: sharedChrome.eager,
		deviceDocuments: [
			...( site.deviceDocumentSelection ? [ 'documentSelection' ] : [] ),
			...( site.additionalProfiles ? [ 'additionalProfiles' ] : [] ),
			...( page.collectResponsiveImages ? [ 'responsiveImages' ] : [] ),
		],
	} );
	const result: DeviceModeProbe = { deviceMode: probed.decision };
	if ( probed.phoneInteractions ) {
		result.phoneInteractions = { url: probed.url, report: probed.phoneInteractions };
		sharedChrome.phoneStates = probed.phoneInteractions.states;
	}
	for ( const [ profile, probe ] of probed.sharedChrome ?? [] ) sharedChrome.results.set( profile, probe );
	const deviceMode = probed.decision;
	if ( deviceMode.mode === 'reflow-only' ) {
		// A reflow route's desktop document also freezes the phone-width reference cell.
		result.reflowViewports = viewports.filter( viewport => viewport !== phoneProfile ).map( viewport => viewport === desktopProfile
			? { ...viewport, referenceWidths: viewport.referenceWidths ?? site.referenceWidths ?? [ 390, 768, 1440 ] }
			: viewport );
		// A forced reflow-only capture (a testing override) checks no route.
		if ( requested === 'auto' ) result.routeComparison = comparison;
	}
	announce( runConfig.server, `[device-mode] ${ deviceMode.mode } (${ deviceMode.durationMs }ms): ${ deviceMode.reason }${ deviceMode.phoneProbe ? `; phone-only controls: ${ deviceMode.phoneProbe.status } (${ deviceMode.phoneProbe.captured }/${ deviceMode.phoneProbe.triggers } captured)` : '' }` );
	return result;
}

/**
 * Shared chrome. Known multi-route inventories probe eagerly, using
 * device-mode pages when available. A one-route inventory waits until the
 * frontier admits another route, then probes before admitting it. No extra
 * renderer joins the pool.
 */
export class SharedChromeProbes {
	readonly enabled: boolean;
	readonly eager: boolean;
	readonly results = new Map< string, SharedChromeProbe >();
	readonly decisions: Array< { url: string; profile: string } & SharedChromeRouteDecision > = [];
	/** The device-mode probe's phone-only states, joined to the desktop evidence. */
	phoneStates: CapturedDialogInteraction[] | undefined;
	/** The profiles a route captures by default: desktop-only under reflow. */
	profiles: Viewport[];
	private probed = false;

	constructor( private readonly run: OpenCaptureRun ) {
		const { entrypoint, urls } = run.inventory;
		this.enabled = Boolean( entrypoint && ( run.config.site.sharedChrome ?? ! run.config.site.viewports ) );
		this.eager = this.enabled && urls.length > 1;
		this.profiles = run.profiles.viewports;
	}

	async ensure(): Promise< void > {
		if ( ! this.enabled || this.probed ) return;
		this.probed = true;
		const { run } = this;
		const { source, page } = run.config;
		const { entrypoint, entryUrl, routeDiagnostics } = run.inventory;
		const browser = run.browser.current;
		const profiles = this.profiles.filter( viewport => ( viewport.id === 'desktop' || viewport.id === 'mobile' ) && ! this.results.has( viewport.id ) );
		const sessionContext = profiles.length ? await sourceContextOptions( browser, entryUrl, { publicUrlsOnly: source.publicUrlsOnly, governors: source.governors } ) : undefined;
		await Promise.all( profiles.map( async viewport => {
			this.results.set( viewport.id, await probeSharedChrome( {
				probeDiagnostic: diagnostic => routeDiagnostics.push( { ...diagnostic, url: entrypoint! } ),
				browser, url: entrypoint!, options: run.profiles.contextOptions( viewport, sessionContext! ), viewport: viewport.id as 'desktop' | 'mobile',
				...( viewport.id === 'desktop' && this.phoneStates ? { additionalStates: this.phoneStates } : {} ),
				sourceTelemetry: source.sourceTelemetry,
				governors: source.governors, publicUrlsOnly: source.publicUrlsOnly, routeScope: source.routeScope,
				cleanupPolicy: page.cleanupPolicy, removeSelectors: page.removeSelectors, prepareCapture: page.prepareCapture, initScript: page.initScript,
				telemetryRequest: page.telemetryRequest,
			} ) );
		} ) );
		for ( const [ profile, result ] of this.results ) {
			announce( run.config.run.server, `[shared-chrome] ${ profile } ${ result.status } (${ result.durationMs }ms)${ result.evidence
				? `: ${ result.evidence.landmarks.length } chrome landmarks, ${ result.evidence.states.length } states (${ result.evidence.unanchored } outside chrome)`
				: `: ${ result.reason }` }` );
		}
	}

	/** The entrypoint's probe for this profile; undefined until probed or for another profile. */
	for( viewport: Viewport ): SharedChromeProbe | undefined {
		if ( ! this.probed || ( viewport.id !== 'desktop' && viewport.id !== 'mobile' ) ) return undefined;
		return this.results.get( viewport.id ) ?? { status: 'skipped', reason: `the entrypoint chrome was not probed for the ${ viewport.id } profile`, durationMs: 0 };
	}
}
