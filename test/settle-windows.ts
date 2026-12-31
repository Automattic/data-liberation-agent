/**
 * Test setup: fixtures answer at once, so capture's waits for late sources are
 * short in every test file. A test whose fixture reacts late on purpose restores
 * the shipped waits with `useShippedSettleWindows()`.
 */
import { onTestFinished } from 'vitest';
import { SOURCE_DEADLINES, SETTLE_WINDOWS } from '../src/lib/screenshot/settle-windows.js';

const shipped = { ...SETTLE_WINDOWS };
const short: typeof SETTLE_WINDOWS = { lateNavigationMs: 100, lateNavigationTotalMs: 200, scriptedPressMs: 300, footerScrollMs: 200, neighbourDisclosureMs: 100, neighbourQuietMs: 50, resizeQuietMs: 50, consentLayoutQuietMs: 50, rootClassQuietMs: 100, loadGeometryResizeMs: 100, deviceRecheckMs: 200, switchPollMs: 50, switchQuietMs: 300 };
Object.assign( SETTLE_WINDOWS, short );

/** Call first in a test to run it with the waits capture ships. */
export function useShippedSettleWindows(): void {
	Object.assign( SETTLE_WINDOWS, shipped );
	onTestFinished( () => { Object.assign( SETTLE_WINDOWS, short ); } );
}

/** Call first in a test whose images or embeds never finish, so it does not sit through the shipped deadlines. */
export function useShortSourceDeadlines( overrides: Partial<typeof SOURCE_DEADLINES> = {} ): void {
	const deadlines = { ...SOURCE_DEADLINES };
	Object.assign( SOURCE_DEADLINES, { swappedMs: 800, readyMs: 4_000, streamMs: 12_000, embedMs: 3_000, lateLoadMs: 3_000, frameFontMs: 3_000, ...overrides } );
	onTestFinished( () => { Object.assign( SOURCE_DEADLINES, deadlines ); } );
}
