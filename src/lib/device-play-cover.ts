import type { Element } from 'domhandler';
import { cascadedValue } from './device-cascade.js';
import type { DeviceSource } from './device-copy-merge.js';
import { isElementNode } from './html-nodes.js';
import { ACTION_MEDIA, MEDIA_COVER } from './screenshot/scripted-media.js';

const ACTION = 'data-blocks-engine-capture-action';

/** The video a cover lies over, when everything it offers to press is a drawn play button for that video. */
function playedMedia( cover: Element, { $, styles }: DeviceSource ): string | undefined {
	const media = cover.attribs[ MEDIA_COVER ];
	const buttons = $( cover ).find( 'button' ).toArray() as Element[];
	return media && buttons.length && buttons.every( button => {
		const icon = button.children.filter( isElementNode );
		return button.attribs[ ACTION ] === 'play-media' && button.attribs[ ACTION_MEDIA ] === media &&
			icon.length === 1 && icon[ 0 ]!.tagName === 'svg' && $( button ).text().trim() === '' &&
			isElementNode( button.parent! ) && /^(?:absolute|fixed)$/.test( cascadedValue( styles, $, button.parent, 'position' ) ?? '' );
	} ) ? media : undefined;
}

/**
 * Whether `covers`, one per device, are one cover over one video whose play
 * button a device's class may size. A reader keeps such a button, a drawing in
 * a layer over the picture, as a box with its own classes, so each device's
 * rules still reach it. It turns other buttons into a control of its own,
 * sized from the default's classes alone.
 */
export function sharesPlayCover( covers: ReadonlyArray< { cover: Element; source: DeviceSource } > ): boolean {
	const media = covers.map( ( { cover, source } ) => playedMedia( cover, source ) );
	return media[ 0 ] !== undefined && media.every( key => key === media[ 0 ] );
}
