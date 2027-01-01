// src/lib/fidelity/embeds.ts
//
// Which visible frame of the copy stands for which frame of the source.
// Frames are matched by box, not by address: a copy may show the same map or
// player from another address than the source's own wrapper.

import type { EmbedStandIn, LayoutObservation, VisibleEmbed } from './score.js';

/** How much a frame's side may differ, as pixels or as a share of the source's, whichever is more. */
const EMBED_SIZE_TOLERANCE_PX = 16;
const EMBED_SIZE_TOLERANCE_SHARE = 0.1;

const near = ( source: number, copy: number ) => Math.abs( source - copy ) <= Math.max( EMBED_SIZE_TOLERANCE_PX, source * EMBED_SIZE_TOLERANCE_SHARE );
type Box = Pick< VisibleEmbed, 'x' | 'y' | 'width' | 'height' >;
export const sameEmbedSize = ( source: Box, copy: Box ): boolean => near( source.width, copy.width ) && near( source.height, copy.height );
const distance = ( left: Box, right: Box ) => Math.hypot( left.x - right.x, left.y - right.y );

export interface EmbedPairs {
	pairs: Array< [ source: VisibleEmbed, copy: VisibleEmbed ] >;
	/** Source frames the copy shows nothing for. */
	missing: VisibleEmbed[];
	/** Source frames the copy shows something else for, and what. */
	replaced: Array< [ source: VisibleEmbed, kind: string ] >;
}

/** Pair the third-party frames `source` shows with what `copy` shows. Empty when either is older evidence without them. */
export function pairEmbeds( source: LayoutObservation, copy: LayoutObservation ): EmbedPairs {
	const result: EmbedPairs = { pairs: [], missing: [], replaced: [] };
	if ( ! source.embeds || ! copy.embeds ) return result;
	const frames = [ ...copy.embeds ];
	// A frame's own size and address say more than where it is: content above may have moved it.
	const take = ( embed: VisibleEmbed, fits: ( frame: VisibleEmbed ) => boolean ): VisibleEmbed | undefined => {
		const best = frames.filter( fits ).sort( ( left, right ) => distance( embed, left ) - distance( embed, right ) )[ 0 ];
		if ( best ) frames.splice( frames.indexOf( best ), 1 );
		return best;
	};
	let open = source.embeds.filter( embed => embed.host );
	for ( const fits of [
		( embed: VisibleEmbed ) => ( frame: VisibleEmbed ) => frame.host === embed.host && sameEmbedSize( embed, frame ),
		( embed: VisibleEmbed ) => ( frame: VisibleEmbed ) => sameEmbedSize( embed, frame ),
		( embed: VisibleEmbed ) => ( frame: VisibleEmbed ) => frame.host === embed.host,
		() => () => true,
	] ) open = open.filter( embed => {
		const frame = take( embed, fits( embed ) );
		if ( frame ) result.pairs.push( [ embed, frame ] );
		return ! frame;
	} );
	// Players and forms the source has too stand for themselves.
	const own = ( source.embedStandIns ?? [] ).map( standIn => standIn.kind );
	const standIns: EmbedStandIn[] = ( copy.embedStandIns ?? [] ).filter( ( { kind } ) => {
		const index = own.indexOf( kind );
		if ( index >= 0 ) own.splice( index, 1 );
		return index < 0;
	} );
	for ( const embed of open ) {
		const standIn = standIns.sort( ( left, right ) => distance( embed, left ) - distance( embed, right ) ).shift();
		if ( standIn ) result.replaced.push( [ embed, standIn.kind ] );
		else result.missing.push( embed );
	}
	return result;
}
