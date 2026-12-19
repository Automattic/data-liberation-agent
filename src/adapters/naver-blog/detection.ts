import type { PlatformDetection } from '../../platform/types.js';

export const detection: PlatformDetection = {
	// Only the desktop host: m.blog.naver.com is a separate app, not this frameset.
	urlPatterns: [ /^blog\.naver\.com$/i ],
	sourceSignals: [
		{
			// Every public blog URL is a frameset shell whose main frame loads the
			// blog's list or post view; the shell itself holds no content.
			pattern: /<iframe\b(?=[^>]*\bid\s*=\s*["']mainFrame["'])(?=[^>]*\bsrc\s*=\s*["'][^"']*\/Post(?:List|View)\.naver\?)[^>]*>/i,
			signal: 'Naver Blog frameset main frame',
		},
	],
};
