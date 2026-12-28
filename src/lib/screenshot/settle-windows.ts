/**
 * How long capture waits for a source to react late before it reads a width.
 * Kept free of imports so the test setup can shorten them for every test file;
 * see `test/settle-windows.ts`.
 */
export const SETTLE_WINDOWS = {
	/** A debounced resize handler's quiet period before a box-tree width is read. */
	resizeQuietMs: 400,
	/** Unchanged root classes needed before a width counts as observed. */
	rootClassQuietMs: 500,
	/** Lets a debounced resize handler answer before a load-width value counts as unmoved. */
	loadGeometryResizeMs: 800,
	/** Extra wait before a differing device rendering is read a second time. */
	deviceRecheckMs: 1_500,
	/** Interval and quiet period of the switch probe: widgets a runtime mounts after `load` arrive seconds apart. */
	switchPollMs: 500,
	switchQuietMs: 4_000,
};
