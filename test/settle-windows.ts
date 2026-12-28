/**
 * Test setup: fixtures answer at once, so capture's waits for late sources are
 * short in every test file. A test whose fixture reacts late on purpose restores
 * the shipped waits with `useShippedSettleWindows()`.
 */
import { onTestFinished } from 'vitest';
import { SETTLE_WINDOWS } from '../src/lib/screenshot/settle-windows.js';

const shipped = { ...SETTLE_WINDOWS };
const short: typeof SETTLE_WINDOWS = { resizeQuietMs: 50, rootClassQuietMs: 100, loadGeometryResizeMs: 100, deviceRecheckMs: 200, switchPollMs: 50, switchQuietMs: 300 };
Object.assign( SETTLE_WINDOWS, short );

/** Call first in a test to run it with the waits capture ships. */
export function useShippedSettleWindows(): void {
	Object.assign( SETTLE_WINDOWS, shipped );
	onTestFinished( () => { Object.assign( SETTLE_WINDOWS, short ); } );
}
