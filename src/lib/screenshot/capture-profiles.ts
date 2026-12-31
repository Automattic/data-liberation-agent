import type { BrowserContextOptions } from 'playwright';

/** Public rendering identity only. Authentication and transport options are not replay metadata. */
export type ReplayBrowserIdentity = Pick<BrowserContextOptions, 'userAgent' | 'isMobile' | 'hasTouch' | 'deviceScaleFactor' | 'locale' | 'timezoneId' | 'colorScheme' | 'reducedMotion' | 'screen'>;

export function replayBrowserIdentity( options: BrowserContextOptions ): ReplayBrowserIdentity {
	const identity: ReplayBrowserIdentity = {};
	for ( const key of [ 'userAgent', 'isMobile', 'hasTouch', 'deviceScaleFactor', 'locale', 'timezoneId', 'colorScheme', 'reducedMotion' ] as const ) {
		if ( options[ key ] !== undefined ) Object.assign( identity, { [ key ]: options[ key ] } );
	}
	if ( options.screen ) identity.screen = { width: options.screen.width, height: options.screen.height };
	return identity;
}

/** A source document's browser identity. The adapter owns device names/UA recipes. */
export interface CaptureProfile {
	id: string;
	width: number;
	height: number;
	/** Resolved through Playwright's public devices map at capture time. */
	device?: string;
	context?: ReplayBrowserIdentity;
	referenceWidths?: number[];
	learnFluid?: boolean;
}

/** Widths frozen for every source document together, and for a route's only document. */
export const REFERENCE_WIDTHS: readonly number[] = [ 390, 768, 1440 ];

/** An adapter's reference widths: one list for every profile, or a list per profile id. */
export type ReferenceWidths = readonly number[] | Readonly<Record<string, readonly number[]>>;

const isWidthList = ( widths: ReferenceWidths ): widths is readonly number[] => Array.isArray( widths );

/**
 * The widths one profile's reference views are frozen at. The profile's own list
 * wins, then the adapter's declaration, then the default: phone 390 and desktop
 * 768/1440 (all three when it is the route's only document), and any other
 * profile its own width.
 */
export function resolveReferenceWidths( profile: CaptureProfile, declared?: ReferenceWidths, onlyDocument = false ): number[] {
	const widths = profile.referenceWidths ?? ( declared && ( isWidthList( declared ) ? declared : declared[ profile.id ] ) );
	if ( widths ) return [ ...widths ];
	if ( profile.id === 'desktop' ) return onlyDocument ? [ ...REFERENCE_WIDTHS ] : [ 768, 1440 ];
	return [ profile.id === 'mobile' ? 390 : profile.width ];
}

/**
 * The widths to observe a planned profile's image renditions at. When the phone
 * and desktop documents turn out identical, export ships one document and uses
 * the image files either pass loaded. A per-profile declaration therefore still
 * visits every width it names, including those the profile freezes no view at.
 */
export function renditionWidths( profile: CaptureProfile, declared?: ReferenceWidths, onlyDocument = false ): number[] {
	const others = declared && ! isWidthList( declared ) ? Object.values( declared ).flat() : [];
	return [ ...new Set( [ ...resolveReferenceWidths( profile, declared, onlyDocument ), ...others ] ) ];
}

/**
 * Whether a document saved under `saved` stands for `planned`: the same browser
 * identity, with every reference width planned now already declared then.
 */
export function savedProfileStands( saved: CaptureProfile | undefined, planned: CaptureProfile ): boolean {
	if ( ! saved ) return false;
	const identity = ( profile: CaptureProfile ) => JSON.stringify( publicCaptureProfile( { ...profile, referenceWidths: undefined } ) );
	const savedWidths = resolveReferenceWidths( saved );
	return identity( saved ) === identity( planned ) && resolveReferenceWidths( planned ).every( width => savedWidths.includes( width ) );
}

/** Keep even JS callers' undeclared transport/auth fields out of stored recipes. */
export function publicCaptureProfile( profile: CaptureProfile ): CaptureProfile {
	return { id: profile.id, width: profile.width, height: profile.height,
		...( profile.device === undefined ? {} : { device: profile.device } ),
		...( profile.context === undefined ? {} : { context: replayBrowserIdentity( profile.context ) } ),
		...( profile.referenceWidths === undefined ? {} : { referenceWidths: [ ...profile.referenceWidths ] } ),
		...( profile.learnFluid === undefined ? {} : { learnFluid: profile.learnFluid } ),
	};
}

export function validateCaptureProfile( profile: CaptureProfile ): void {
	if ( ! /^[a-z][a-z0-9-]*$/.test( profile.id ) || ! Number.isInteger( profile.width ) || profile.width <= 0 ||
		! Number.isInteger( profile.height ) || profile.height <= 0 ||
		profile.referenceWidths?.length === 0 ||
		profile.referenceWidths?.some( width => ! Number.isInteger( width ) || width <= 0 ) ) throw new Error( 'Invalid source capture profile' );
}
