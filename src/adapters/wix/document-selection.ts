import * as cheerio from 'cheerio';
import { readDocument } from '../../lib/parsed-documents.js';
import type { DeviceDocumentSelection } from '../../lib/document-selection.js';
import type { CaptureProfile } from '../../lib/screenshot/capture-profiles.js';

export function wixAdditionalProfiles( desktopHtml: string ): CaptureProfile[] {
	const $ = cheerio.load( desktopHtml );
	if ( $( 'meta#wixDesktopViewport[name="viewport"]' ).length !== 1 || $( 'body' ).hasClass( 'responsive' ) ) return [];
	return [ { id: 'tablet', device: 'iPad (gen 7)', width: 768, height: 900, referenceWidths: [ 390, 768, 1440 ], learnFluid: true } ];
}

/** Bounded translation of classic Wix request identities verified on public responses.
 * iPad receives the tablet head despite its Mobile token. Explicit phone browser
 * families precede Android tablet fallback (Opera Mini's Android UA lacks Mobile).
 * This is not image-kit's viewport-dependent image-fitting predicate.
 */
export const WIX_CLASSIC_DEVICE_SELECTION: DeviceDocumentSelection = {
	kind: 'device', id: 'wix-classic-request-identity/v1',
	documents: [ 'desktop', 'mobile', 'tablet' ], defaultDocument: 'desktop',
	rules: [
		{ userAgent: 'iPad', flags: 'i', document: 'tablet' },
		{ userAgent: 'iPhone|iPod|Android.*Mobile|BlackBerry|IEMobile|Windows Phone|Opera Mini', flags: 'i', document: 'mobile' },
		{ userAgent: 'Android', flags: 'i', document: 'tablet' },
	],
	evidence: 'Public classic Wix responses classify desktop browser UAs as Desktop, iPhone/iPod/Android Mobile/BlackBerry/Windows Phone/Opera Mini as Smartphone, and iPad/Android tablet UAs as Tablet. Explicit phone browser families precede Android fallback. Thunderbolt consumes viewMode and deviceInfo.deviceClass; this bounded UA translation does not claim the complete private server classifier.',
};

/** Responsive (Studio) Wix sites keep one viewport meta and width-driven
 * layout CSS, but still answer phone request identities with a
 * `device-mobile-responsive` document whose widgets (forms, menus) carry their
 * phone layout at every width. Live public responses serve iPad and Android
 * tablet UAs the desktop document, so only phone families select `mobile`.
 */
export const WIX_STUDIO_DEVICE_SELECTION: DeviceDocumentSelection = {
	kind: 'device', id: 'wix-studio-request-identity/v1',
	documents: [ 'desktop', 'mobile' ], defaultDocument: 'desktop',
	rules: [
		{ userAgent: 'iPad', flags: 'i', document: 'desktop' },
		{ userAgent: 'iPhone|iPod|Android.*Mobile|BlackBerry|IEMobile|Windows Phone|Opera Mini', flags: 'i', document: 'mobile' },
	],
	evidence: 'Public responsive Wix responses keep body.responsive and #wixDesktopViewport for every identity. Desktop, iPad and Android tablet UAs receive the desktop document at 390, 768 and 1440 CSS px; iPhone, Android Mobile and Opera Mini UAs receive body.device-mobile-responsive with phone widget layout at every width. This bounded UA translation does not claim the complete private server classifier.',
};

function wixStudioDocumentSelection( desktop: ReturnType<typeof readDocument>, mobile: ReturnType<typeof readDocument> ): DeviceDocumentSelection | undefined {
	const viewport = 'meta#wixDesktopViewport[name="viewport"]';
	if ( desktop( viewport ).length !== 1 || mobile( viewport ).length !== 1 ) return undefined;
	if ( ! desktop( 'body' ).hasClass( 'responsive' ) || desktop( 'body' ).hasClass( 'device-mobile-responsive' ) ) return undefined;
	if ( ! mobile( 'body' ).hasClass( 'responsive' ) || ! mobile( 'body' ).hasClass( 'device-mobile-responsive' ) ) return undefined;
	return WIX_STUDIO_DEVICE_SELECTION;
}

export function wixDocumentSelection( documents: Readonly<Record<string, string>> ): DeviceDocumentSelection | undefined {
	const desktop = readDocument( documents.desktop ?? '' );
	const mobile = readDocument( documents.mobile ?? '' );
	if ( desktop( 'body' ).hasClass( 'responsive' ) ) return wixStudioDocumentSelection( desktop, mobile );
	if ( desktop( 'meta#wixDesktopViewport[name="viewport"]' ).length !== 1 ||
		mobile( 'meta#wixMobileViewport[name="viewport"]' ).length !== 1 ||
		! mobile( 'body' ).hasClass( 'device-mobile-optimized' ) || mobile( 'body' ).hasClass( 'responsive' ) ) return undefined;
	if ( documents.tablet ) {
		const tablet = readDocument( documents.tablet );
		if ( tablet( 'meta#wixTabletViewport[name="viewport"]' ).length !== 1 || ! tablet( 'body' ).hasClass( 'device-mobile-non-optimized' ) ) throw new Error( 'Wix tablet document identity is unproven' );
	}
	return WIX_CLASSIC_DEVICE_SELECTION;
}
