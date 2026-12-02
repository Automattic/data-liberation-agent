/**
 * The run's progress clock: stamps every `CaptureProgress` event with the
 * time since the run started and since its phase started, and forwards it to
 * the caller's `onProgress`. Phases read `phaseStartedAt` for their timing logs.
 */
import type { CaptureProgress } from '../capture.js';

export class CaptureProgressClock {
	private phase = '';
	phaseStartedAt: number;

	constructor( readonly startedAt: number, private readonly onProgress?: ( progress: CaptureProgress ) => void ) {
		this.phaseStartedAt = startedAt;
	}

	readonly emit = ( event: CaptureProgress ): void => {
		const now = Date.now();
		if ( event.phase !== this.phase ) {
			this.phase = event.phase;
			this.phaseStartedAt = now;
		}
		this.onProgress?.( { ...event, elapsedMs: now - this.startedAt, phaseElapsedMs: now - this.phaseStartedAt } );
	};
}
