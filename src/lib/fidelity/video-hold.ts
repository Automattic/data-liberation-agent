import type { Page } from 'playwright';

/** Screenshot-only media pose. Never changes authored autoplay/loop/poster attributes. */
export async function holdVideoFrames( page: Page ): Promise<void> {
	await page.evaluate( async () => {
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
			const timer = setTimeout( finish, loading ? 5_000 : 2_000 );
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
		if ( ! rewound.length ) return;
		const styles = rewound.map( video => video.getAttribute( 'style' ) );
		for ( const video of rewound ) {
			video.style.setProperty( 'transition', 'none', 'important' );
			video.style.setProperty( 'visibility', 'hidden', 'important' );
		}
		await presented();
		rewound.forEach( ( video, index ) => {
			const style = styles[ index ];
			if ( style === null ) video.removeAttribute( 'style' );
			else video.setAttribute( 'style', style );
		} );
		await presented();
	} );
}
