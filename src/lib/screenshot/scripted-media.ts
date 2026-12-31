// Browser-side facts shared by candidate ranking and the existing scripted press.
// They run in the page so cover geometry is measured before the handler changes it.
export const MEDIA_STAMP = 'data-blocks-engine-capture-media-probe';
export const MEDIA_COVER_STAMP = 'data-blocks-engine-capture-media-cover-probe';
/** The part of a covered player that its cover hides: the media and the runtime's own controls. */
export const MEDIA_PLAYER_STAMP = 'data-blocks-engine-capture-media-player-probe';
export const MEDIA_KEY = 'data-blocks-engine-capture-media-key';
export const MEDIA_COVER = 'data-blocks-engine-capture-media-cover';
export const ACTION_MEDIA = 'data-blocks-engine-capture-action-media';

export type MediaPress = { key: string; cover?: string };

export const hasCoveredMediaCandidate = ( signatures: readonly string[] ) => signatures.some( signature => /\|media-[\da-z]+-\d+(?:-\d+)?$/.test( signature ) );

// Compare document-space boxes, not the viewport origin: the baseline lazy-load
// walk has already brought below-the-fold players on screen and reset the scroll.
// An overlay and a media container can be siblings below the same player root.
export const MEDIA_COVERS_SOURCE = `(button, media) => {
	if (media.contains(button) || button.contains(media)) return [];
	const box = media.getBoundingClientRect();
	const overlaps = other => Math.min(box.right, other.right) > Math.max(box.left, other.left) &&
		Math.min(box.bottom, other.bottom) > Math.max(box.top, other.top);
	const buttonBox = button.getBoundingClientRect();
	if (!overlaps(buttonBox)) return [];
	const covers = [];
	for (let node = button; node && node !== document.body && !node.contains(media); node = node.parentElement) {
		if (node.checkVisibility({visibilityProperty: true, opacityProperty: true}) && overlaps(node.getBoundingClientRect())) covers.push(node);
		// Also allow a poster/cover alongside the button or its overlay.
		for (const sibling of node.parentElement.children) {
			if (sibling === node || sibling.contains(media) || sibling.matches('video,audio,button')) continue;
			if (!sibling.matches('img,picture') && !sibling.querySelector('img,picture') && getComputedStyle(sibling).backgroundImage === 'none') continue;
			const siblingBox = sibling.getBoundingClientRect();
			if (sibling.checkVisibility({visibilityProperty: true, opacityProperty: true}) && overlaps(siblingBox) &&
				Math.min(buttonBox.right, siblingBox.right) > Math.max(buttonBox.left, siblingBox.left) &&
				Math.min(buttonBox.bottom, siblingBox.bottom) > Math.max(buttonBox.top, siblingBox.top)) covers.push(sibling);
		}
	}
	return covers;
}`;

// The media and what sits with it under the cover, such as the player's own
// control bar: the outermost box around the media, without the button, that no
// cover leaves uncovered.
export const COVERED_PLAYER_SOURCE = `(button, media, covers) => {
	const boxes = covers.map(cover => cover.getBoundingClientRect());
	const covered = box => boxes.some(cover => cover.left <= box.left + 1 && cover.top <= box.top + 1 && cover.right >= box.right - 1 && cover.bottom >= box.bottom - 1);
	let player = media;
	for (let node = media.parentElement; node && node !== document.body && !node.contains(button) && covered(node.getBoundingClientRect()); node = node.parentElement) player = node;
	return player;
}`;

// Use authored identity first, then the tag and declared sources. Count repeated
// identities in DOM order, not by the button's profile-specific probe slot or
// the media's controls, resolution, visibility or current playback state.
export const STAMP_MEDIA_SOURCE = `(media, attribute) => {
	const counts = new Map();
	const used = new Set();
	for (const element of media) {
		const authored = element.closest('[id]');
		const sources = [element.getAttribute('src'), ...Array.from(element.querySelectorAll('source[src]'), node => node.getAttribute('src'))];
		const namedPlayer = authored === element || authored?.querySelectorAll('video,audio').length === 1;
		const identity = JSON.stringify([element.localName, authored?.id, namedPlayer ? [] : sources]);
		const occurrence = (counts.get(identity) || 0) + 1;
		counts.set(identity, occurrence);
		let hash = 2166136261;
		for (let i = 0; i < identity.length; i++) hash = Math.imul(hash ^ identity.charCodeAt(i), 16777619);
		const base = 'media-' + (hash >>> 0).toString(36) + '-' + occurrence;
		let key = base;
		for (let n = 2; used.has(key); n++) key = base + '-' + n;
		used.add(key);
		element.setAttribute(attribute, key);
	}
}`;
