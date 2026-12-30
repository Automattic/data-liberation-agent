import { EventEmitter } from 'node:events';
import type { Page, Request } from 'playwright';
import { expect, it, vi } from 'vitest';
import { watchClosedWorkerRequests } from './closed-worker-requests.js';

it( 'keeps a worker session finish as evidence without settling the Playwright request', async () => {
  const session = Object.assign( new EventEmitter(), { send: vi.fn().mockResolvedValue( undefined ) } );
  const newCDPSession = vi.fn().mockResolvedValue( session );
  const page = Object.assign( new EventEmitter(), { context: () => ( { newCDPSession } ) } );
  const watcher = watchClosedWorkerRequests( page as unknown as Page, () => {} );
  await Promise.resolve();

  const url = 'http://localhost/data';
  const request = { method: () => 'GET', url: () => url, headers: () => ( {} ) } as Request;
  const sessionId = 'worker';
  const emit = ( method: string, params: Record< string, unknown > = {} ) => {
    session.emit( 'Target.receivedMessageFromTarget', { sessionId, message: JSON.stringify( { method, params: { requestId: '1', ...params } } ) } );
  };
  session.emit( 'Target.attachedToTarget', { sessionId } );
  emit( 'Network.requestWillBeSent', { request: { method: 'GET', url, headers: {} } } );
  page.emit( 'request', request );
  emit( 'Network.responseReceived' );
  emit( 'Network.loadingFinished' );
  expect( watcher.evidence( request ) ).toEqual( { worker: true, workerAlive: true, workerFinished: true, responseReceived: true } );
  session.emit( 'Target.detachedFromTarget', { sessionId } );
  expect( watcher.evidence( request ) ).toMatchObject( { workerAlive: false, workerFinished: true } );
  expect( watcher.take( new Map( [ [ request, Date.now() ] ] ) ) ).toEqual( [] );
  const sameKey = { ...request } as Request;
  page.emit( 'request', sameKey );
  expect( watcher.evidence( request ) ).toEqual( {} );
  expect( watcher.evidence( sameKey ) ).toEqual( {} );
  page.emit( 'requestfinished', request );
  expect( watcher.evidence( sameKey ) ).toEqual( {} );
  page.emit( 'requestfinished', sameKey );
  page.emit( 'request', request );
  expect( watcher.evidence( request ) ).toEqual( {} );
  expect( newCDPSession ).toHaveBeenCalledTimes( 1 );
  expect( session.send.mock.calls.map( ( [ method ] ) => method ) ).toEqual( [ 'Target.setAutoAttach', 'Target.sendMessageToTarget' ] );
} );
