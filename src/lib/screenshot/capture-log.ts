import type { CaptureLogSink } from './types.js';

/** Best-effort log forwarder — never throws into the capture loop. */
export function sendLog( server: CaptureLogSink | undefined, message: string ): void {
	if ( /^\[(?:restart|retry)\]/.test( message ) ) console.error( message );
	if ( ! server ) return;
	try {
		void server.sendLoggingMessage( { level: 'info', data: message } );
	} catch {
		/* logging transport not available */
	}
}

/** A capture decision both the log sink and stderr record. */
export function announce( server: CaptureLogSink | undefined, message: string ): void {
	sendLog( server, message );
	process.stderr.write( `${ message }\n` );
}
