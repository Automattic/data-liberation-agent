import { sameMediaAspectRatio } from './media-aspect-ratio.js';
import type { SrcsetCandidate } from './srcset.js';

/** With no adequate kept file, choose the smallest adequate same-crop file,
 * or the widest available. Callers supply only page-named files within their byte limits. */
export function responsiveCoverageRendition<T>(
	requiredWidth: number,
	kept: readonly T[],
	available: readonly T[],
	width: ( candidate: T ) => number,
): T | undefined {
	if ( !( requiredWidth > 0 ) || kept.some( candidate => width( candidate ) >= requiredWidth ) ) return;
	const ordered = [ ...available ].sort( ( a, b ) => width( a ) - width( b ) );
	const choice = ordered.find( candidate => width( candidate ) >= requiredWidth ) ?? ordered.at( -1 );
	return choice !== undefined && !kept.includes( choice ) ? choice : undefined;
}

/** Shared dimension ceiling for capture representatives and portable export. */
export const MAX_PORTABLE_MEDIA_DIMENSION = 2048;

/** Shared per-file byte ceiling for a portable media file outside a responsive family. */
export const MAX_PORTABLE_MEDIA_BYTES = 5 * 1024 * 1024;
export const MAX_PORTABLE_RESPONSIVE_MEDIA_BYTES = 8 * 1024 * 1024;

/** Prefer a known portable width; density-only candidates have no pixel bound.
 * With a measured deficit, this can also nominate the next file to acquire. */
export function portableSrcsetRepresentative(candidates: readonly SrcsetCandidate[], requiredWidth = 0, kept: readonly SrcsetCandidate[] = []): SrcsetCandidate | undefined {
	if ( requiredWidth > 0 ) return responsiveCoverageRendition( requiredWidth, kept, candidates.filter( candidate => !candidate.density ), candidate => candidate.size );
	// Width descriptors alone understate portrait originals. Rendition suffixes
	// in this same srcset supply the aspect ratio for suffixless originals.
	const heightRatio = Math.max(1, ...candidates.map(candidate => {
		const suffix = candidate.url.split(/[?#]/, 1)[0].match(/-(\d+)x(\d+)\.[^./]+$/);
		return suffix ? Number(suffix[2]) / Number(suffix[1]) : 1;
	}));
	const bounded = candidates.filter(candidate => {
		const suffix = candidate.url.split(/[?#]/, 1)[0].match(/-(\d+)x(\d+)\.[^./]+$/);
		const dimension = Math.max(
			candidate.density ? 0 : candidate.size * (suffix ? 1 : heightRatio),
			...(suffix ? [Number(suffix[1]), Number(suffix[2])] : [0])
		);
		return dimension <= MAX_PORTABLE_MEDIA_DIMENSION;
	});
	return (bounded.length ? bounded : candidates).reduce<SrcsetCandidate | undefined>(
		(widest, candidate) => !widest || candidate.size > widest.size ? candidate : widest,
		undefined
	);
}

/** Captured responsive renditions kept per image beside its representative, when fewer were drawn. */
export const MAX_PORTABLE_CAPTURED_RENDITIONS = 3;

/**
 * Bound an image's captured responsive renditions. Above-ceiling files are
 * added only when needed for measured coverage. Those the source drew at a compared
 * width (`drawn`) are all kept; the rest fill up to `limit` with a width-spread
 * set. Aliases without a known width (independent crops or files) are kept.
 * Dropped renditions fall back to the image's representative.
 */
export function boundedResponsiveRenditions(urls: readonly string[], widths: Readonly<Record<string, number>> = {}, drawn: ReadonlySet<string> = new Set(), limit = MAX_PORTABLE_CAPTURED_RENDITIONS, coverage?: {
	representative: string;
	renderedWidths: Readonly<Record<string, number>>;
	files: ReadonlyMap<string, { width: number; height: number; fits: boolean }>;
}): string[] {
	const dimension = ( url: string ) => {
		const file = coverage?.files.get( url );
		return file ? Math.max( file.width, file.height ) : widths[url];
	};
	const sized = urls.filter(url => widths[url] !== undefined && dimension( url ) <= MAX_PORTABLE_MEDIA_DIMENSION)
		.sort((a, b) => widths[a] - widths[b] || a.localeCompare(b));
	const kept = new Set(sized.filter(url => drawn.has(url)));
	const rest = sized.filter(url => !kept.has(url));
	const free = Math.min(rest.length, Math.max(0, limit - kept.size));
	const step = (rest.length - 1) / Math.max(1, free - 1);
	for (let index = 0; index < free; index++) kept.add(rest[Math.round(index * step)]);
	if ( coverage ) {
		const family = [ coverage.representative, ...urls ];
		for ( const owner of family.sort( ( a, b ) => ( coverage.renderedWidths[b] ?? 0 ) - ( coverage.renderedWidths[a] ?? 0 ) ) ) {
			const drawnFile = coverage.files.get( owner );
			if ( ! drawnFile || dimension( owner ) <= MAX_PORTABLE_MEDIA_DIMENSION || ! coverage.renderedWidths[owner] ) continue;
			const available = family.filter( url => {
				const file = coverage.files.get( url );
				return file?.fits && sameMediaAspectRatio( file, drawnFile );
			} );
			const choice = responsiveCoverageRendition( coverage.renderedWidths[owner],
				available.filter( url => kept.has( url ) || url === coverage.representative ), available,
				url => coverage.files.get( url )!.width );
			if ( choice !== undefined ) {
				kept.add( choice );
				// Verify the drawn file too, so export can distinguish its crop and
				// know which measured box the selected substitute must cover.
				kept.add( owner );
			}
		}
	}
	return urls.filter(url => widths[url] === undefined || kept.has(url));
}
