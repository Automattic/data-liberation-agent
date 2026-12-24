/**
 * Requests a page's web worker left open when it terminated or closed.
 *
 * Playwright emits `request` for a dedicated worker's traffic, but once the
 * worker is gone it never emits `requestfinished` or `requestfailed`, and no
 * public API says which worker a request belongs to. A CDP session of our own
 * supplies that: it attaches to each worker, sees what the worker sends and
 * settles, and is told when the worker goes.
 *
 * CDP request ids are not on Playwright's `Request`, so the two are matched by
 * method, URL and `Referer`. Several requests can share those, so one is
 * reported only when every open request sharing them is accounted for by a
 * closed worker. Anything unproven is left alone: a worker nested in a worker
 * or owned by a cross-origin iframe, a service worker, a browser without CDP,
 * and a request sent as the worker starts, before our session is listening
 * (Playwright resumes the worker, so pausing it for us does not close that gap).
 */
import type { CDPSession, Page, Request } from 'playwright';
import { orElse } from '../failure-class.js';

export interface ClosedWorkerRequests {
  /** Of the `open` requests (with when each was issued), those a closed worker left behind. Each is returned once. */
  take( open: ReadonlyMap< Request, number > ): Request[];
}

interface WorkerMessage {
  method?: string;
  params?: { requestId: string; request?: { method: string; url: string; headers: Record< string, string > } };
}

const requestKey = ( method: string, url: string, referer = '' ) => `${ method } ${ url } ${ referer }`;

/** Watch `page`'s workers from here on. `onChange` runs when [[ClosedWorkerRequests.take]] may have more to return. */
export function watchClosedWorkerRequests( page: Page, onChange: () => void ): ClosedWorkerRequests {
  /** Each live worker's open requests, by CDP session and request id. */
  const live = new Map< string, Map< string, string > >();
  /** Requests closed workers left open, not yet matched, and when the last of those workers closed. */
  const left = new Map< string, { count: number; closedAt: number } >();

  const attach = async () => {
    let session: CDPSession;
    try { session = await page.context().newCDPSession( page ); }
    catch { return; /* No CDP, or the page closed first: nothing is proven. */ }
    session.on( 'Target.attachedToTarget', ( { sessionId } ) => {
      live.set( sessionId, new Map() );
      // Never retain bodies for this session.
      const message = JSON.stringify( { id: 1, method: 'Network.enable', params: { maxTotalBufferSize: 0, maxResourceBufferSize: 0 } } );
      session.send( 'Target.sendMessageToTarget', { sessionId, message } ).catch( orElse( undefined ) );
    } );
    session.on( 'Target.receivedMessageFromTarget', ( { sessionId, message } ) => {
      const { method, params } = JSON.parse( message ) as WorkerMessage;
      const open = live.get( sessionId );
      if ( ! open || ! params ) return;
      if ( method === 'Network.requestWillBeSent' ) {
        const { request } = params;
        open.set( params.requestId, requestKey( request!.method, request!.url, request!.headers.Referer ) );
      } else if ( method === 'Network.loadingFinished' || method === 'Network.loadingFailed' ) {
        open.delete( params.requestId );
        if ( left.size ) onChange();
      }
    } );
    session.on( 'Target.detachedFromTarget', ( { sessionId } ) => {
      const open = live.get( sessionId );
      if ( ! open ) return;
      live.delete( sessionId );
      for ( const key of open.values() ) left.set( key, { count: ( left.get( key )?.count ?? 0 ) + 1, closedAt: Date.now() } );
      if ( left.size ) onChange();
    } );
    // Unflattened, because a public CDPSession cannot address a flattened child.
    await session.send( 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false, filter: [ { type: 'worker' } ] } ).catch( orElse( undefined ) );
  };
  void attach();

  return {
    take( open ) {
      const taken: Request[] = [];
      for ( const [ key, { count, closedAt } ] of left ) {
        // A request issued after the worker closed cannot be the worker's.
        const sharing = [ ...open ].filter( ( [ request, issued ] ) =>
          issued <= closedAt && requestKey( request.method(), request.url(), request.headers().referer ) === key );
        const ownedByLiveWorker = [ ...live.values() ].some( requests => [ ...requests.values() ].includes( key ) );
        if ( sharing.length > count || ( sharing.length && ownedByLiveWorker ) ) continue;
        left.delete( key );
        taken.push( ...sharing.map( ( [ request ] ) => request ) );
      }
      return taken;
    },
  };
}
