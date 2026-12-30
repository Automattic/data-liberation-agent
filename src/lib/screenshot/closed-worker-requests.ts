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
 * settled only when every open request sharing them is accounted for by a
 * closed worker. Held-wait evidence uses the same key, but omits worker facts
 * when multiple requests share it. Anything unproven is left alone: a worker
 * nested in a worker or owned by a cross-origin iframe, a service worker,
 * a browser without CDP, and a request sent before our session is listening
 * (Playwright resumes the worker, so pausing it for us does not close that gap).
 */
import type { CDPSession, Page, Request } from 'playwright';
import { orElse } from '../failure-class.js';
import type { HeldRequest } from './phase-ledger.js';

export interface ClosedWorkerRequests {
  /** Of the `open` requests (with when each was issued), those a closed worker left behind. Each is returned once. */
  take( open: ReadonlyMap< Request, number > ): Request[];
  /** Observations only; never used to tell a wait that a request has settled. */
  evidence( request: Request ): Pick< HeldRequest, 'worker' | 'workerAlive' | 'workerFinished' | 'responseReceived' >;
}

interface WorkerObservation {
  key: string;
  sessionId: string;
  responseReceived?: true;
  finished: boolean;
}

interface EvidenceMatch {
  requests: Set< Request >;
  worker?: WorkerObservation;
  ambiguous?: true;
}

interface WorkerMessage {
  method?: string;
  params?: { requestId: string; request?: { method: string; url: string; headers: Record< string, string > } };
}

const requestKey = ( method: string, url: string, referer = '' ) => `${ method } ${ url } ${ referer }`;

/** Watch `page`'s workers from here on. `onChange` runs when [[ClosedWorkerRequests.take]] may have more to return. */
export function watchClosedWorkerRequests( page: Page, onChange: () => void ): ClosedWorkerRequests {
  /** Each live worker's open requests, by CDP session and request id. */
  const live = new Map< string, Map< string, WorkerObservation > >();
  // Keep a CDP completion only while its Playwright counterpart is still open.
  const matches = new Map< string, EvidenceMatch >();
  const matchFor = ( key: string ) => {
    const match = matches.get( key ) ?? { requests: new Set< Request >() };
    matches.set( key, match );
    return match;
  };
  const pageKey = ( request: Request ) => requestKey( request.method(), request.url(), request.headers().referer );
  const keys = new WeakMap< Request, string >();
  page.on( 'request', request => {
    const key = pageKey( request );
    keys.set( request, key );
    const match = matchFor( key );
    match.requests.add( request );
    if ( match.requests.size > 1 ) match.ambiguous = true;
  } );
  const forget = ( request: Request ) => {
    const key = keys.get( request );
    if ( key === undefined ) return;
    const match = matches.get( key );
    if ( match?.requests.delete( request ) && ! match.requests.size ) matches.delete( key );
    keys.delete( request );
  };
  const discardUnmatched = ( observation: WorkerObservation ) => {
    const match = matches.get( observation.key );
    if ( match?.worker === observation && ! match.requests.size ) matches.delete( observation.key );
  };
  page.on( 'requestfinished', forget );
  page.on( 'requestfailed', forget );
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
        if ( ! request ) return;
        // Redirects reuse a CDP id, but Playwright gives each hop its own Request.
        const previous = open.get( params.requestId );
        if ( previous ) discardUnmatched( previous );
        const key = requestKey( request.method, request.url, request.headers.Referer );
        const observation = { key, sessionId, finished: false };
        open.set( params.requestId, observation );
        const match = matchFor( key );
        if ( match.worker ) match.ambiguous = true;
        match.worker = observation;
      } else if ( method === 'Network.responseReceived' ) {
        const observation = open.get( params.requestId );
        if ( observation ) observation.responseReceived = true;
      } else if ( method === 'Network.loadingFinished' || method === 'Network.loadingFailed' ) {
        const observation = open.get( params.requestId );
        if ( observation ) {
          observation.finished = method === 'Network.loadingFinished';
          discardUnmatched( observation );
        }
        open.delete( params.requestId );
        if ( left.size ) onChange();
      }
    } );
    session.on( 'Target.detachedFromTarget', ( { sessionId } ) => {
      const open = live.get( sessionId );
      if ( ! open ) return;
      live.delete( sessionId );
      for ( const observation of open.values() ) {
        const { key } = observation;
        discardUnmatched( observation );
        left.set( key, { count: ( left.get( key )?.count ?? 0 ) + 1, closedAt: Date.now() } );
      }
      if ( left.size ) onChange();
    } );
    // Unflattened, because a public CDPSession cannot address a flattened child.
    await session.send( 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false, filter: [ { type: 'worker' } ] } ).catch( orElse( undefined ) );
  };
  void attach();

  return {
    evidence( request ) {
      const key = keys.get( request );
      const match = key === undefined ? undefined : matches.get( key );
      if ( ! match?.worker || match.ambiguous || ! match.requests.has( request ) ) return {};
      const { sessionId, finished, responseReceived } = match.worker;
      return { worker: true, workerAlive: live.has( sessionId ), workerFinished: finished, ...( responseReceived ? { responseReceived } : {} ) };
    },
    take( open ) {
      const taken: Request[] = [];
      for ( const [ key, { count, closedAt } ] of left ) {
        // A request issued after the worker closed cannot be the worker's.
        const sharing = [ ...open ].filter( ( [ request, issued ] ) =>
          issued <= closedAt && pageKey( request ) === key );
        const ownedByLiveWorker = [ ...live.values() ].some( requests => [ ...requests.values() ].some( observation => observation.key === key ) );
        if ( sharing.length > count || ( sharing.length && ownedByLiveWorker ) ) continue;
        left.delete( key );
        for ( const [ request ] of sharing ) {
          forget( request );
          taken.push( request );
        }
      }
      return taken;
    },
  };
}
