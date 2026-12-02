/**
 * Source profiles: the browser identities a capture loads each route as.
 *
 * Each profile loads as a real browser: builders can select viewport
 * metadata, navigation, and layout from the identity, and anti-bot challenges
 * refuse Playwright's default HeadlessChrome one.
 */
import type { BrowserContextOptions } from 'playwright';
import { validateCaptureProfile } from './capture-profiles.js';
import { defaultViewports, SCREENSHOT_DEVICE_SCALE_FACTOR, type SiteProbeConfig, type Viewport } from './types.js';

export interface SourceProfiles {
	/** Every profile a dual route captures, in capture order. */
	viewports: Viewport[];
	desktopProfile?: Viewport;
	phoneProfile?: Viewport;
	/** Browser context options for `viewport` on top of the harvested source session. */
	contextOptions( viewport: Viewport, sessionContext: BrowserContextOptions ): BrowserContextOptions;
}

export async function resolveSourceProfiles( site: Pick< SiteProbeConfig, 'viewports' > ): Promise< SourceProfiles > {
	const { devices } = await import('playwright');
	const { defaultBrowserType: _defaultBrowserType, ...IPHONE_17_CONTEXT } = devices['iPhone 17'];
	const viewports = site.viewports ?? defaultViewports(IPHONE_17_CONTEXT.viewport);
	for ( const viewport of viewports ) validateCaptureProfile( viewport );
	// failure-class: programmer
	if ( new Set( viewports.map( viewport => viewport.id ) ).size !== viewports.length ) throw new Error( 'Duplicate source capture profile' );
	// Keep desktop DPR native: source scripts can use it for geometry as well
	// as raster resolution. Reducing it is not a screenshot-only optimization.
	// Resolve device/caller overrides first. createSourceContext then applies the
	// matching wire and navigator identity to this final UA, not the desktop seed.
	const contextOptions = ( viewport: Viewport, sessionContext: BrowserContextOptions ): BrowserContextOptions => {
		const device = viewport.device ? devices[ viewport.device ] : undefined;
		// failure-class: programmer
		if ( viewport.device && ! device ) throw new Error( `Unknown source device profile: ${ viewport.device }` );
		const { defaultBrowserType: _deviceType, ...deviceContext } = device ?? {};
		return {
			...( viewport.id === 'mobile'
				? { ...sessionContext, ...IPHONE_17_CONTEXT }
				: sessionContext ),
			deviceScaleFactor:
				viewport.id === 'desktop'
					? SCREENSHOT_DEVICE_SCALE_FACTOR
					: viewport.id === 'mobile' ? IPHONE_17_CONTEXT.deviceScaleFactor : 1,
			ignoreHTTPSErrors: true,
			...deviceContext, ...viewport.context,
			viewport: { width: viewport.width, height: viewport.height },
		};
	};
	return {
		viewports, contextOptions,
		desktopProfile: viewports.find( viewport => viewport.id === 'desktop' ),
		phoneProfile: viewports.find( viewport => viewport.id === 'mobile' ),
	};
}
