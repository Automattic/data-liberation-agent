import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createManagedBrowser } from './managed-browser.js';

const { mockLaunch, mockPwLaunch, mockStartSourceProxy } = vi.hoisted(() => ({
  mockLaunch: vi.fn(),
  mockPwLaunch: vi.fn(),
  mockStartSourceProxy: vi.fn(),
}));
vi.mock('./browser-kit.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('./browser-kit.js')>();
  return { ...mod, launchBrowser: mockLaunch };
});
vi.mock('playwright', () => ({
  chromium: { launch: mockPwLaunch, connectOverCDP: vi.fn() },
}));

vi.mock('./source-proxy.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./source-proxy.js')>(),
  startSourceProxy: mockStartSourceProxy,
}));

function fakeContext(newPage: () => Promise<unknown>) {
  const context = new EventEmitter();
  return Object.assign(context, {
    newPage: vi.fn(newPage),
    addInitScript: vi.fn(),
    pages: () => [],
    close: vi.fn(async () => { context.emit('close'); }),
  });
}

type FakeContext = ReturnType<typeof fakeContext>;

function fakeBrowser(newContext?: () => Promise<FakeContext>) {
  const browser = new EventEmitter();
  let context: FakeContext | undefined;
  return Object.assign(browser, {
    contexts: () => context ? [context] : [],
    newContext: vi.fn(async () => {
      // Playwright rejects pending commands when the browser disconnects.
      context = await (newContext?.() ?? new Promise<never>((_, reject) => {
        browser.once('disconnected', () => reject(new Error('browser disconnected')));
      }));
      return context;
    }),
    close: vi.fn(async () => {
      await context?.close();
      browser.emit('disconnected');
    }),
    isConnected: () => true,
  });
}

function fakeSession() {
  let connected = true;
  let pageClosed = false;
  return {
    browser: { isConnected: () => connected },
    page: { id: Symbol('page'), isClosed: () => pageClosed },
    close: vi.fn(async () => {
      connected = false;
    }),
    disconnect: () => {
      connected = false;
    },
    closePage: () => {
      pageClosed = true;
    },
  };
}

beforeEach(() => {
  mockLaunch.mockReset();
  mockPwLaunch.mockReset();
});

describe('createManagedBrowser', () => {
  it('concurrent acquires share one launch', async () => {
    const session = fakeSession();
    let resolveLaunch!: (s: unknown) => void;
    mockLaunch.mockReturnValueOnce(new Promise((r) => { resolveLaunch = r; }));
    const managed = createManagedBrowser({});

    const a = managed.openLease().acquire();
    const b = managed.openLease().acquire();
    resolveLaunch(session);
    const [ra, rb] = await Promise.all([a, b]);

    expect(mockLaunch).toHaveBeenCalledTimes(1);
    expect(ra.page).toBe(session.page);
    expect(rb.page).toBe(session.page);
  });

  it('relaunches on the next acquire after the browser disconnects', async () => {
    const s1 = fakeSession();
    const s2 = fakeSession();
    mockLaunch.mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
    const managed = createManagedBrowser({});

    expect((await managed.openLease().acquire()).page).toBe(s1.page);
    s1.disconnect();
    expect((await managed.openLease().acquire()).page).toBe(s2.page);
    expect(mockLaunch).toHaveBeenCalledTimes(2);
    expect(s1.close).toHaveBeenCalledTimes(1);
  });

  it('relaunches on the next acquire after the page is closed', async () => {
    const s1 = fakeSession();
    const s2 = fakeSession();
    mockLaunch.mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
    const managed = createManagedBrowser({});

    expect((await managed.openLease().acquire()).page).toBe(s1.page);
    s1.closePage();
    expect((await managed.openLease().acquire()).page).toBe(s2.page);
    expect(mockLaunch).toHaveBeenCalledTimes(2);
    expect(s1.close).toHaveBeenCalledTimes(1);
  });

  it('rejects acquire after end() without relaunching', async () => {
    const s1 = fakeSession();
    mockLaunch.mockResolvedValueOnce(s1);
    const managed = createManagedBrowser({});

    await managed.openLease().acquire();
    await managed.end();
    expect(s1.close).toHaveBeenCalledTimes(1);
    await expect(managed.openLease().acquire()).rejects.toThrow('after end()');
    expect(mockLaunch).toHaveBeenCalledTimes(1);
  });

  it('never launches when end() comes before any acquire', async () => {
    const managed = createManagedBrowser({});
    await managed.end();
    await expect(managed.openLease().acquire()).rejects.toThrow('after end()');
    expect(mockLaunch).not.toHaveBeenCalled();
  });

  it('reset() closes the session and a fresh lease gets a fresh one', async () => {
    const s1 = fakeSession();
    const s2 = fakeSession();
    mockLaunch.mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
    const managed = createManagedBrowser({});

    await managed.openLease().acquire();
    await managed.reset();
    expect(s1.close).toHaveBeenCalledTimes(1);
    expect((await managed.openLease().acquire()).page).toBe(s2.page);
  });

  it('a lease opened before reset() cannot acquire after it while a fresh lease can', async () => {
    const s1 = fakeSession();
    const s2 = fakeSession();
    mockLaunch.mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
    const managed = createManagedBrowser({});

    const stale = managed.openLease();
    expect((await stale.acquire()).page).toBe(s1.page);
    await managed.reset();

    await expect(stale.acquire()).rejects.toThrow('lease invalidated');
    expect(mockLaunch).toHaveBeenCalledTimes(1);
    expect((await managed.openLease().acquire()).page).toBe(s2.page);
    expect(mockLaunch).toHaveBeenCalledTimes(2);
  });

  it('isValid() flips false after reset() and end() so late results can fence themselves', async () => {
    mockLaunch.mockResolvedValueOnce(fakeSession());
    const managed = createManagedBrowser({});

    const lease = managed.openLease();
    await lease.acquire();
    expect(lease.isValid()).toBe(true);

    await managed.reset();
    expect(lease.isValid()).toBe(false);

    const fresh = managed.openLease();
    expect(fresh.isValid()).toBe(true);
    await managed.end();
    expect(fresh.isValid()).toBe(false);
  });

  it('surfaces a launch failure from acquire, then retries on the next acquire', async () => {
    const s2 = fakeSession();
    mockLaunch.mockRejectedValueOnce(new Error('no chrome')).mockResolvedValueOnce(s2);
    const managed = createManagedBrowser({});

    await expect(managed.openLease().acquire()).rejects.toThrow('no chrome');
    expect((await managed.openLease().acquire()).page).toBe(s2.page);
  });

  it('reset() during a pending launch closes its session and invalidates the lease', async () => {
    const s1 = fakeSession();
    let resolveLaunch!: (s: unknown) => void;
    mockLaunch.mockReturnValueOnce(new Promise((r) => { resolveLaunch = r; }));
    const managed = createManagedBrowser({});

    const pending = managed.openLease().acquire();
    const pendingRejects = expect(pending).rejects.toThrow('lease invalidated');
    const resetDone = managed.reset();
    resolveLaunch(s1);
    await resetDone;

    expect(s1.close).toHaveBeenCalledTimes(1);
    await pendingRejects;
    expect(mockLaunch).toHaveBeenCalledTimes(1);
  });

  it('reset() settles within its bound while a launch hangs, then closes the late session', async () => {
    vi.useFakeTimers();
    try {
      let resolveLaunch!: (s: unknown) => void;
      mockLaunch.mockReturnValueOnce(new Promise((r) => { resolveLaunch = r; }));
      const managed = createManagedBrowser({});

      const pending = managed.openLease().acquire();
      const pendingRejects = expect(pending).rejects.toThrow('lease invalidated');
      const resetDone = managed.reset();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(resetDone).resolves.toBeUndefined();

      const s1 = fakeSession();
      resolveLaunch(s1);
      await vi.advanceTimersByTimeAsync(0);
      expect(s1.close).toHaveBeenCalledTimes(1);
      await pendingRejects;
    } finally {
      vi.useRealTimers();
    }
  });

  it('an acquire that joined a dead launch retries instead of failing fresh-launch style', async () => {
    const s1 = fakeSession();
    s1.disconnect();
    const s2 = fakeSession();
    let resolveLaunch!: (s: unknown) => void;
    mockLaunch
      .mockReturnValueOnce(new Promise((r) => { resolveLaunch = r; }))
      .mockResolvedValueOnce(s2);
    const managed = createManagedBrowser({});

    const first = managed.openLease().acquire();
    const joiner = managed.openLease().acquire();
    const firstRejects = expect(first).rejects.toThrow('disconnected right after launch');
    resolveLaunch(s1);

    await firstRejects;
    expect((await joiner).page).toBe(s2.page);
    expect(mockLaunch).toHaveBeenCalledTimes(2);
    expect(s1.close).toHaveBeenCalledTimes(1);
  });

  it('acquire rejects when the launch hangs, closes the late session once, and relaunches next time', async () => {
    vi.useFakeTimers();
    try {
      let resolveLaunch!: (s: unknown) => void;
      const s2 = fakeSession();
      mockLaunch
        .mockReturnValueOnce(new Promise((r) => { resolveLaunch = r; }))
        .mockResolvedValueOnce(s2);
      const managed = createManagedBrowser({});

      const pending = managed.openLease().acquire();
      const pendingRejects = expect(pending).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(60_000);
      await pendingRejects;

      const s1 = fakeSession();
      resolveLaunch(s1);
      await vi.advanceTimersByTimeAsync(0);
      expect(s1.close).toHaveBeenCalledTimes(1);

      expect((await managed.openLease().acquire()).page).toBe(s2.page);
      expect(mockLaunch).toHaveBeenCalledTimes(2);
      expect(s1.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reset() during a hung launch plus the launch timeout close the late session exactly once', async () => {
    vi.useFakeTimers();
    try {
      let resolveLaunch!: (s: unknown) => void;
      mockLaunch.mockReturnValueOnce(new Promise((r) => { resolveLaunch = r; }));
      const managed = createManagedBrowser({});

      const pending = managed.openLease().acquire();
      const pendingRejects = expect(pending).rejects.toThrow('timed out');
      const resetDone = managed.reset();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(resetDone).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_000);
      await pendingRejects;

      const s1 = fakeSession();
      resolveLaunch(s1);
      await vi.advanceTimersByTimeAsync(0);
      expect(s1.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('end() resolves even when the close hangs', async () => {
    vi.useFakeTimers();
    try {
      const s1 = fakeSession();
      s1.close.mockReturnValue(new Promise(() => {}));
      mockLaunch.mockResolvedValueOnce(s1);
      const managed = createManagedBrowser({});

      await managed.openLease().acquire();
      const done = managed.end();
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(done).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('launchBrowser close()', () => {
  let proxyCloses: Array<ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    proxyCloses = [];
    mockStartSourceProxy.mockReset().mockImplementation(async () => {
      const close = vi.fn();
      proxyCloses.push(close);
      return { server: 'http://127.0.0.1:1', bypass: '<-loopback>', close };
    });
  });

  function expectProxiesClosed(count: number) {
    expect(proxyCloses).toHaveLength(count);
    for (const close of proxyCloses) expect(close).toHaveBeenCalledTimes(1);
  }

  it('closes the proxy when Chromium launch rejects', async () => {
    mockPwLaunch.mockRejectedValueOnce(new Error('launch failed'));
    const { launchBrowser } = await vi.importActual<typeof import('./browser-kit.js')>(
      './browser-kit.js'
    );
    await expect(launchBrowser({})).rejects.toThrow('launch failed');
    expectProxiesClosed(1);
  });

  it('closes a browser that connects after the deadline', async () => {
    vi.useFakeTimers();
    try {
      let resolveLaunch!: (browser: unknown) => void;
      const browser = fakeBrowser();
      mockPwLaunch.mockReturnValueOnce(new Promise((resolve) => { resolveLaunch = resolve; }));

      const { launchBrowser } = await vi.importActual<typeof import('./browser-kit.js')>(
        './browser-kit.js'
      );
      const pendingRejects = expect(launchBrowser({})).rejects.toThrow('browser connect timed out');
      await vi.advanceTimersByTimeAsync(60_000);
      await pendingRejects;

      resolveLaunch(browser);
      await vi.advanceTimersByTimeAsync(0);
      expect(browser.close).toHaveBeenCalledTimes(1);
      expectProxiesClosed(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still closes the browser when page.close() hangs', async () => {
    vi.useFakeTimers();
    try {
      const page = { close: vi.fn(() => new Promise<void>(() => {})) };
      const browser = fakeBrowser(async () => fakeContext(async () => page));
      mockPwLaunch.mockResolvedValueOnce(browser);

      const { launchBrowser } = await vi.importActual<typeof import('./browser-kit.js')>(
        './browser-kit.js'
      );
      const session = await launchBrowser({});
      const closing = session.close();
      await vi.advanceTimersByTimeAsync(3_000);
      await closing;

      expect(page.close).toHaveBeenCalledTimes(1);
      expect(browser.close).toHaveBeenCalledTimes(1);
      expectProxiesClosed(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects within the bound and closes the browser when newContext() hangs', async () => {
    vi.useFakeTimers();
    try {
      const browser = fakeBrowser();
      mockPwLaunch.mockResolvedValueOnce(browser);

      const { launchBrowser } = await vi.importActual<typeof import('./browser-kit.js')>(
        './browser-kit.js'
      );
      const pendingRejects = expect(launchBrowser({})).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(30_000);
      await pendingRejects;
      expect(browser.close).toHaveBeenCalledTimes(1);
      expectProxiesClosed(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects within the bound and closes the browser when newPage() hangs', async () => {
    vi.useFakeTimers();
    try {
      const browser = fakeBrowser(async () => fakeContext(() => new Promise(() => {})));
      mockPwLaunch.mockResolvedValueOnce(browser);

      const { launchBrowser } = await vi.importActual<typeof import('./browser-kit.js')>(
        './browser-kit.js'
      );
      const pendingRejects = expect(launchBrowser({})).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(30_000);
      await pendingRejects;
      expect(browser.close).toHaveBeenCalledTimes(1);
      expectProxiesClosed(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a page that arrives after the deadline is closed instead of orphaned', async () => {
    vi.useFakeTimers();
    try {
      let resolvePage!: (p: unknown) => void;
      const latePage = { close: vi.fn(async () => {}) };
      const ctx = fakeContext(() => new Promise((r) => { resolvePage = r; }));
      const browser = fakeBrowser(async () => ctx);
      mockPwLaunch.mockResolvedValueOnce(browser);

      const { launchBrowser } = await vi.importActual<typeof import('./browser-kit.js')>(
        './browser-kit.js'
      );
      const pendingRejects = expect(launchBrowser({})).rejects.toThrow('page create timed out');
      await vi.advanceTimersByTimeAsync(30_000);
      await pendingRejects;
      expect(browser.close).toHaveBeenCalledTimes(1);
      expectProxiesClosed(2);

      resolvePage(latePage);
      await vi.advanceTimersByTimeAsync(0);
      expect(latePage.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a hanging newContext() rejects and closes the browser', async () => {
    vi.useFakeTimers();
    try {
      const browser = fakeBrowser();
      mockPwLaunch.mockResolvedValueOnce(browser);

      const { launchBrowser } = await vi.importActual<typeof import('./browser-kit.js')>(
        './browser-kit.js'
      );
      const pendingRejects = expect(launchBrowser({})).rejects.toThrow('context create timed out');
      await vi.advanceTimersByTimeAsync(30_000);
      await pendingRejects;
      expect(browser.close).toHaveBeenCalledTimes(1);
      expectProxiesClosed(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves with a page when context and page creation settle promptly', async () => {
    const page = { close: vi.fn(async () => {}) };
    const browser = fakeBrowser(async () => fakeContext(async () => page));
    mockPwLaunch.mockResolvedValueOnce(browser);

    const { launchBrowser } = await vi.importActual<typeof import('./browser-kit.js')>(
      './browser-kit.js'
    );
    const session = await launchBrowser({});
    expect(session.page).toBe(page);
    expect(browser.close).not.toHaveBeenCalled();
    expect(proxyCloses).toHaveLength(2);
    for (const close of proxyCloses) expect(close).not.toHaveBeenCalled();
    await session.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    expectProxiesClosed(2);
  });

  it('closes the browser when page creation fails after launch', async () => {
    const browser = fakeBrowser(async () => {
      throw new Error('no context');
    });
    mockPwLaunch.mockResolvedValueOnce(browser);

    const { launchBrowser } = await vi.importActual<typeof import('./browser-kit.js')>(
      './browser-kit.js'
    );
    await expect(launchBrowser({})).rejects.toThrow('no context');
    expect(browser.close).toHaveBeenCalledTimes(1);
    expectProxiesClosed(2);
  });
});
