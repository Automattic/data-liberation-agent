import type { Page } from 'playwright';

/** How long an autoplay video in view may take to start before the view is called unready. */
const VIDEO_START_MS = 10_000;

/**
 * Let every autoplay video in view begin, before anything pauses it. A player
 * can lay a still over its video and take it away only once playback advances:
 * paused earlier, it would freeze that still where a visitor sees the video.
 * Chromium also delays autoplay until it expects to play without a stall, so a
 * large file on a slow connection can hold a frame for many seconds unstarted.
 * Returns the media that did not start in time; failed media is not waited for.
 */
export async function startAutoplayVideos( page: Page, timeoutMs = VIDEO_START_MS ): Promise<string[]> {
	return page.evaluate( async timeoutMs => {
		const deadline = performance.now() + timeoutMs;
		const frame = () => new Promise<void>( resolve => requestAnimationFrame( () => resolve() ) );
		const inView = ( video: HTMLVideoElement ) => {
			const rect = video.getBoundingClientRect();
			return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
		};
		const late = await Promise.all( [ ...document.querySelectorAll( 'video' ) ].map( async video => {
			// The page learns of playback from timeupdate, at most 250 ms apart.
			const heard = () => video.played.length > 0 && video.played.end( video.played.length - 1 ) > 1;
			if ( ! video.autoplay || ! inView( video ) || heard() ) return [];
			let advanced = false, refused = false;
			const onTime = () => { advanced ||= video.currentTime > 0; };
			// The clock runs on during the event. Read it before the page's own handler
			// does: read after it, a handler that still saw zero would count as told.
			video.addEventListener( 'timeupdate', onTime, true );
			try {
				let decided = 0;
				while ( performance.now() < deadline ) {
					// The page's own handler may answer the first advance with a seek.
					if ( advanced && ! video.seeking ) { await frame(); await frame(); if ( ! video.seeking ) return []; }
					if ( refused || video.error || video.networkState === HTMLMediaElement.NETWORK_EMPTY || video.networkState === HTMLMediaElement.NETWORK_NO_SOURCE ) return [];
					if ( video.paused && ! advanced ) {
						if ( video.played.length ) return []; // The page stopped it.
						if ( video.readyState === HTMLMediaElement.HAVE_ENOUGH_DATA ) {
							// Autoplay follows at once unless the page or the browser declined it.
							decided ||= performance.now();
							if ( performance.now() - decided > 500 ) return [];
						} else if ( video.readyState === HTMLMediaElement.HAVE_FUTURE_DATA ) {
							video.play().catch( error => { refused ||= error.name === 'NotAllowedError'; } );
						}
					}
					await frame();
				}
				return [ video.currentSrc ];
			} finally { video.removeEventListener( 'timeupdate', onTime, true ); }
		} ) );
		return late.flat();
	}, timeoutMs );
}

/**
 * Screenshot-only media pose. Never changes authored autoplay/loop/poster attributes.
 * Returns the media of rendered videos whose first frame had not arrived when the
 * wait ended: what they paint then says nothing about the page.
 */
export async function holdVideoFrames( page: Page ): Promise<string[]> {
	return page.evaluate( async () => {
		const late: string[] = [];
		const rewound: HTMLVideoElement[] = [];
		const presented = () => new Promise<void>( resolve => requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) ) );
		await Promise.all( [ ...document.querySelectorAll( 'video' ) ].map( video => new Promise<void>( resolve => {
			// The poster of a video that waits to be played is already deterministic;
			// do not replace it with a decoded frame by forcing a load or a seek.
			// An autoplay video shows its poster only until its media arrives, so
			// one still loading is held at the frame a loaded one is held at.
			const loading = video.autoplay && ( video.networkState === HTMLMediaElement.NETWORK_LOADING || video.readyState >= HTMLMediaElement.HAVE_METADATA );
			const poster = video.paused && video.currentTime === 0 && video.poster && ! loading;
			video.pause();
			// A video with no media named yet has no frame to wait for.
			const empty = video.networkState === HTMLMediaElement.NETWORK_EMPTY && ! video.hasAttribute( 'src' ) && ! video.querySelector( 'source' );
			if ( poster || video.error || empty ) { resolve(); return; }
			const finish = () => {
				clearTimeout( timer );
				video.removeEventListener( 'loadedmetadata', seek );
				video.removeEventListener( 'loadeddata', ready );
				video.removeEventListener( 'seeked', ready );
				video.removeEventListener( 'error', finish );
				resolve();
			};
			const ready = () => { if ( ! video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA ) finish(); };
			const seek = () => {
				try { video.currentTime = 0; } catch { finish(); return; } // Unseekable live streams have no zero frame.
				rewound.push( video );
				ready();
			};
			// Missing/failed media must not stall an entire reference cell.
			const timer = setTimeout( () => {
				// A stream the page has yet to fill counts as loading for as long as nobody plays it.
				const idle = ! video.autoplay && video.currentSrc.startsWith( 'blob:' );
				const arriving = ! idle && video.networkState === HTMLMediaElement.NETWORK_LOADING && video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA;
				if ( ( arriving || video.seeking ) && video.getClientRects().length ) late.push( video.currentSrc );
				finish();
			}, loading ? 5_000 : 2_000 );
			video.addEventListener( 'loadedmetadata', seek );
			video.addEventListener( 'loadeddata', ready );
			video.addEventListener( 'seeked', ready );
			video.addEventListener( 'error', finish );
			if ( video.readyState >= HTMLMediaElement.HAVE_METADATA ) seek();
		} ) ) );
		// seeked/loadeddata precede compositor presentation of the decoded frame.
		if ( document.querySelector( 'video' ) ) await presented();
		// Pausing a playing video on a busy machine can leave its last played frame
		// on screen: the seek reports time 0, and so does requestVideoFrameCallback,
		// but the paused video draws nothing newer. Seeking away and back does not
		// help a file served without byte ranges, whose every seek lands on 0.
		// Hiding the video for a frame makes the browser draw the current one.
		if ( ! rewound.length ) return late;
		const sheet = new CSSStyleSheet();
		sheet.replaceSync( 'video{visibility:hidden!important;transition:none!important}' );
		document.adoptedStyleSheets.push( sheet );
		await presented();
		document.adoptedStyleSheets = document.adoptedStyleSheets.filter( adopted => adopted !== sheet );
		await presented();
		return late;
	} );
}
