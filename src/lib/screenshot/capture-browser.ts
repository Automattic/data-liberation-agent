/**
 * The capture's shared browser: one instance every route worker uses,
 * restarted only at idle segment boundaries, and relaunched at most
 * `MAX_CRASH_RELAUNCHES` times when it disconnects mid-segment.
 */
import type { Browser } from 'playwright';
import { connectBrowser } from '../browser-kit/index.js';
import { orElse } from '../failure-class.js';
import { sendLog } from './capture-log.js';
import type { CaptureLogSink } from './types.js';

const MAX_CRASH_RELAUNCHES = 3;

export class CaptureBrowser {
	restarts = 0;
	urlsSinceRestart = 0;
	// One relaunch shared by every worker that saw the same browser die, bounded
	// so a browser that crashes on every launch still ends the run.
	private crashRelaunch: Promise< boolean > | null = null;
	private crashRelaunches = 0;

	private constructor( public current: Browser, private readonly server: CaptureLogSink | undefined, private readonly stopped: () => boolean ) {}

	/** `stopped` is true once the capture returned or the time budget closed the browser on purpose. */
	static async launch( server: CaptureLogSink | undefined, stopped: () => boolean ): Promise< CaptureBrowser > {
		return new CaptureBrowser( ( await connectBrowser( {} ) ) as unknown as Browser, server, stopped );
	}

	replaceCrashed( crashed: Browser ): Promise< boolean > {
		if ( this.current !== crashed ) return Promise.resolve( true );
		// The time budget closed this browser on purpose.
		if ( this.stopped() ) return Promise.resolve( false );
		if ( ! this.crashRelaunch ) {
			if ( this.crashRelaunches >= MAX_CRASH_RELAUNCHES ) return Promise.resolve( false );
			this.crashRelaunches++;
			sendLog( this.server, '[restart] browser disconnected mid-segment; relaunching' );
			void crashed.close().catch( orElse( undefined ) );
			this.crashRelaunch = connectBrowser( {} )
				.then(
					async ( next ) => {
						if ( this.stopped() ) {
							await next.close().catch( orElse( undefined ) );
							return false;
						}
						this.current = next as unknown as Browser;
						this.restarts++;
						return true;
					},
					() => false
				)
				.finally( () => {
					this.crashRelaunch = null;
				} );
		}
		return this.crashRelaunch;
	}

	/** Close and relaunch an idle browser at a segment boundary. */
	async restart(): Promise< void > {
		sendLog( this.server, `[restart] closing browser after ${ this.urlsSinceRestart } URLs` );
		await this.current.close().catch( orElse( undefined ) );
		this.current = ( await connectBrowser( {} ) ) as unknown as Browser;
		this.restarts++;
		this.urlsSinceRestart = 0;
	}
}
