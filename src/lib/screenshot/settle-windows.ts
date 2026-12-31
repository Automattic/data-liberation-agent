/**
 * How long capture waits for a source to react late before it reads a width.
 * Kept free of imports so the test setup can shorten them for every test file;
 * see `test/settle-windows.ts`.
 */
export const SETTLE_WINDOWS = {
	/** Further wait for a navigation control's click to change the URL before the next control is clicked. */
	lateNavigationMs: 1_000,
	/** Total of those further waits one route probe spends on controls that never navigate. */
	lateNavigationTotalMs: 5_000,
	/** Observe a scripted link or button through delayed effects and page transitions. */
	scriptedPressMs: 1_200,
	/** Lets a page finish what scrolling it started before a footer button is pressed; a "back to top" control can hide itself 3 s later. */
	footerScrollMs: 4_000,
	/** Wait for a neighbouring disclosure panel to answer a press. */
	neighbourDisclosureMs: 500,
	/** Unchanged markup needed before an opened neighbouring panel counts as at rest. */
	neighbourQuietMs: 100,
	/** A debounced resize handler's quiet period before a box-tree width is read. */
	resizeQuietMs: 400,
	/** Unchanged consent banner facts needed before a banner width counts as laid out. */
	consentLayoutQuietMs: 50,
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

/** The longest capture waits for source content that never finishes. */
export const SOURCE_DEADLINES = {
	/** The `load` event, and then a quiet network, before a page's layout is taken as stable. */
	loadMs: 5_000,
	/** A rendition swapped by scrolling or preparation, before the baseline is measured. */
	swappedMs: 4_000,
	/** In-flight images, before the reference is frozen. */
	readyMs: 10_000,
	/** Images whose successful response is still streaming its body. */
	streamMs: 60_000,
	/** An embedded document that still shows its loading notice, once per document. */
	embedMs: 15_000,
	/** A page another load finished, whose own scripts, fonts or pictures are still arriving. */
	lateLoadMs: 10_000,
	/** Fonts the text of an embedded frame is still loading, before the reference is measured. */
	frameFontMs: 20_000,
};
