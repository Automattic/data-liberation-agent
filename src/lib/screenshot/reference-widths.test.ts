import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { LiberationHooks } from '../../adapters/page-actions.js';
import { capture as wixCapture } from '../../adapters/wix/capture.js';
import { createReferenceCollector, priorFidelityReference, type FidelityReference, type ReferenceEntry } from '../fidelity/reference.js';
import { FIDELITY_REFERENCE_SCHEMA } from '../diagnostics/schemas.js';
import { cleanupPolicy } from '../source-cleanup.js';
import { renditionWidths } from './capture-profiles.js';
import type { CaptureRun } from './capture-run.js';
import type { ManifestEntry } from './manifest-queue.js';
import { claimRoute, planRouteProfiles } from './route-plan.js';
import { screenshotPhaseConfig } from './screenshot-config.js';
import type { ScreenshotOpts } from './types.js';

const url = 'https://example.com/';
const classic = '<!doctype html><meta id="wixDesktopViewport" name="viewport" content="width=device-width"><body>';
const responsive = classic.replace( '<body>', '<body class="responsive">' );
const viewports = [ { id: 'desktop', width: 1440, height: 900 }, { id: 'mobile', width: 390, height: 844 } ];

const directories: string[] = [];
afterEach( () => { for ( const directory of directories.splice( 0 ) ) rmSync( directory, { recursive: true, force: true } ); } );
function outputDirectory(): string {
	const directory = mkdtempSync( join( tmpdir(), 'reference-widths-' ) );
	directories.push( directory );
	return directory;
}

/** Plan one route as capture does, declaring its reference cells to a real collector. */
async function planRoute( outputDir: string, desktopHtml: string, options: { liberation?: LiberationHooks; reflow?: boolean; existing?: ManifestEntry } ) {
	const { liberation, reflow, existing } = options;
	const collector = createReferenceCollector( outputDir, url, [ url ], { resume: existing && priorFidelityReference( outputDir, url ) } );
	const opts: ScreenshotOpts = {
		urls: [ url ], outputDir, force: ! existing, captureImages: false,
		additionalProfiles: liberation?.additionalProfiles, referenceWidths: liberation?.referenceWidths,
		declareSourceProfile: collector.declare, incompleteSavedProfile: collector.incompleteSavedProfile,
	};
	const run = {
		config: screenshotPhaseConfig( opts ), inventory: {},
		artifacts: { manifest: { getEntry: () => existing, claimSlug: async ( slug: string ) => slug } },
		profiles: { viewports, desktopProfile: viewports[ 0 ] },
		site: { reflowViewports: reflow ? [ viewports[ 0 ] ] : undefined },
	} as unknown as CaptureRun;
	const claim = ( await claimRoute( run, url, false, 0 ) )!;
	const profiles = planRouteProfiles( run, claim, { decision: { mode: reflow ? 'reflow-only' : 'dual', reason: 'fixture' } } );
	const before = profiles.profiles.length;
	profiles.declareAdditional( desktopHtml );
	for ( const profile of profiles.profiles.slice( before ) ) collector.declare( url, profile );
	const receipt = join( outputDir, 'capture-receipt.json' );
	writeFileSync( receipt, JSON.stringify( { source: { url }, routes: [ { url, path: 'website/index.html' } ] } ) );
	const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
	const cells: Record<string, number[]> = {};
	for ( const cell of manifest.scope.cells! ) ( cells[ cell.profile ] ??= [] ).push( cell.viewport );
	return { profiles, manifest, cells };
}

describe( 'reference widths per source document', () => {
	it.each( [
		{ route: 'classic Wix', liberation: wixCapture, html: classic, cells: { desktop: [ 390, 768, 1440 ], mobile: [ 390, 768 ], tablet: [ 768, 1440 ] }, phoneRenditions: [ 390, 768, 1440 ] },
		{ route: 'responsive Wix', liberation: wixCapture, html: responsive, cells: { desktop: [ 390, 768, 1440 ], mobile: [ 390, 768 ] }, phoneRenditions: [ 390, 768, 1440 ] },
		{ route: 'Wix with only a desktop document', liberation: wixCapture, html: responsive, reflow: true, cells: { desktop: [ 390, 768, 1440 ] } },
		{ route: 'no declaration', html: classic, cells: { desktop: [ 768, 1440 ], mobile: [ 390 ] }, phoneRenditions: [ 390 ] },
		{ route: 'no declaration, only a desktop document', html: classic, reflow: true, cells: { desktop: [ 390, 768, 1440 ] } },
	] )( 'declares only the views each device can show: $route', async ( { liberation, html, reflow, cells, phoneRenditions } ) => {
		const planned = await planRoute( outputDirectory(), html, { liberation, reflow } );
		expect( planned.cells ).toEqual( cells );
		expect( Object.fromEntries( planned.profiles.profiles.map( profile => [ profile.id, profile.referenceWidths ] ) ) ).toEqual( cells );
		// Dropping a reference view must not drop the image renditions observed there.
		const phone = planned.profiles.profiles.find( profile => profile.id === 'mobile' );
		expect( phone && renditionWidths( phone, liberation?.referenceWidths ) ).toEqual( phoneRenditions );
	} );

	it( 'resumes an older Wix capture that holds the dropped views without loading a page', async () => {
		const outputDir = outputDirectory();
		const saved = { desktop: 'html/homepage.html', mobile: 'html-mobile/homepage.html', tablet: 'html-tablet/homepage.html' };
		const sidecars = [ 'sections/homepage.json', 'sections-mobile/homepage.json', ...Object.keys( saved ).map( id => `layout-geometry/homepage.${ id }.json` ) ];
		for ( const path of [ ...Object.values( saved ), ...sidecars ] ) {
			mkdirSync( join( outputDir, path, '..' ), { recursive: true } );
			writeFileSync( join( outputDir, path ), classic );
		}
		const widths = [ 390, 768, 1440 ];
		const recipes = { desktop: viewports[ 0 ], mobile: viewports[ 1 ], tablet: { id: 'tablet', width: 768, height: 900, device: 'iPad (gen 7)' } };
		const existing = {
			slug: 'homepage', capturedAt: '', html: saved.desktop, mobileHtml: saved.mobile, cleanup: { policy: cleanupPolicy(), reports: [] },
			profiles: Object.fromEntries( Object.entries( recipes ).map( ( [ id, recipe ] ) => [ id, { html: saved[ id as keyof typeof saved ], recipe: { ...recipe, referenceWidths: widths, ...( id === 'tablet' ? { learnFluid: true } : {} ) } } ] ) ),
		} as unknown as ManifestEntry;
		// The old phone view at 1440px ran out of budget, which used to recapture the phone document.
		const entries = Object.keys( recipes ).flatMap( profile => widths.map( viewport => {
			const reasons = profile === 'mobile' && viewport === 1440 ? [ 'reference observation exceeded its budget' ] : [];
			return { sourceUrl: url, profile, device: profile, viewport, viewportHeight: 900, state: 'baseline', readiness: { ready: ! reasons.length, reasons } } satisfies ReferenceEntry;
		} ) );
		const cells = entries.map( ( { sourceUrl, profile, viewport, state } ) => ( { sourceUrl, profile, viewport, state } ) );
		writeFileSync( join( outputDir, 'fidelity-reference.json' ), JSON.stringify( { schema: FIDELITY_REFERENCE_SCHEMA, captureId: 'first', sourceUrl: url, scope: { cells }, entries } ) );

		const { profiles, manifest, cells: kept } = await planRoute( outputDir, classic, { liberation: wixCapture, existing } );
		expect( profiles.profiles.map( profile => [ profile.id, profiles.planFor( profile ).needsLoad ] ) ).toEqual( [ [ 'desktop', false ], [ 'mobile', false ], [ 'tablet', false ] ] );
		expect( kept ).toEqual( { desktop: [ 390, 768, 1440 ], mobile: [ 390, 768 ], tablet: [ 768, 1440 ] } );
		expect( manifest.entries.map( entry => `${ entry.profile }@${ entry.viewport }` ) ).toEqual( manifest.scope.cells!.map( cell => `${ cell.profile }@${ cell.viewport }` ) );
	} );
} );
