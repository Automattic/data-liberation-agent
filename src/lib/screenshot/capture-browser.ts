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
import { windowHeightRuns, type WindowHeightRun } from './interaction-capture.js';

const MAX_CRASH_RELAUNCHES = 3;

export class CaptureBrowser {
	restarts = 0;
	urlsSinceRestart = 0;
	// One relaunch shared by every worker that saw the same browser die, bounded
	// so a browser that crashes on every launch still ends the run.
	private crashRelaunch: Promise< boolean > | null = null;
	private crashRelaunches = 0;

	private constructor( public current: Browser, private readonly server: CaptureLogSink | undefined, private readonly stopped: () => boolean, private readonly heights: WindowHeightRun ) {}

	/** `stopped` is true once the capture returned or the time budget closed the browser on purpose, at `abandonAt`. */
	static async launch( server: CaptureLogSink | undefined, stopped: () => boolean, abandonAt?: number ): Promise< CaptureBrowser > {
		const heights: WindowHeightRun = { known: new Map(), abandonAt };
		return new CaptureBrowser( await CaptureBrowser.connect( heights ), server, stopped, heights );
	}

	private static async connect( heights: WindowHeightRun ): Promise< Browser > {
		const browser = ( await connectBrowser( {} ) ) as unknown as Browser;
		windowHeightRuns.set( browser, heights );
		return browser;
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
			this.crashRelaunch = CaptureBrowser.connect( this.heights )
				.then(
					async ( next ) => {
						if ( this.stopped() ) {
							await next.close().catch( orElse( undefined ) );
							return false;
						}
						this.current = next;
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
		this.current = await CaptureBrowser.connect( this.heights );
		this.restarts++;
		this.urlsSinceRestart = 0;
	}
}
