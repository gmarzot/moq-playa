import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Player } from './player.js';

beforeEach(() => {
  vi.stubGlobal('document', {
    hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    createElement: () => ({ style: {}, appendChild: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(),
      getContext: vi.fn(() => ({ drawImage: vi.fn() })) }),
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Player — page lifecycle', () => {
  it('a page that becomes visible or resumes reconnects now; hiding does not', async () => {
    const player = new Player({ style: {}, appendChild: vi.fn() } as never, { url: 'https://relay.example/moq', namespace: 'test' });
    const reconnectNow = vi.spyOn((player as any).engine, 'reconnectNow').mockImplementation(() => {});
    try {
      (player as any).onLifecycle('hidden');
      expect(reconnectNow).not.toHaveBeenCalled();
      (player as any).onLifecycle('visible');
      (player as any).onLifecycle('resumed');
      expect(reconnectNow).toHaveBeenCalledTimes(2);
    } finally { await player.destroy(); }
  });

  it('resuming while playing restarts suspended media and audio; while paused it does not', async () => {
    const player = new Player({ style: {}, appendChild: vi.fn() } as never, { url: 'https://relay.example/moq', namespace: 'test' });
    vi.spyOn((player as any).engine, 'reconnectNow').mockImplementation(() => {});
    const resumeMedia = vi.spyOn((player as any).engine, 'resumeSuspendedPlayback').mockImplementation(() => {});
    const audioResume = vi.fn(async () => {});
    (player as any).audioCtx = { state: 'suspended', resume: audioResume };
    try {
      (player as any)._state = 'paused';
      (player as any).onLifecycle('resumed');
      expect(resumeMedia).not.toHaveBeenCalled();
      expect(audioResume).not.toHaveBeenCalled();

      (player as any)._state = 'playing';
      (player as any).onLifecycle('frozen');
      (player as any).onLifecycle('resumed');
      expect(resumeMedia).toHaveBeenCalledTimes(1);
      expect(audioResume).toHaveBeenCalledTimes(1);
    } finally {
      (player as any).audioCtx = null;
      await player.destroy();
    }
  });
});

describe('Player — page suspension', () => {
  /** A player, and a way to fire the listeners it installed on document and window. */
  function setup() {
    const win = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    vi.stubGlobal('window', win);
    const player = new Player({ style: {}, appendChild: vi.fn() } as never, { url: 'https://relay.example/moq', namespace: 'test' });
    const engine = (player as any).engine;
    const reconnectNow = vi.spyOn(engine, 'reconnectNow').mockImplementation(() => {});
    vi.spyOn(engine, 'resumeSuspendedPlayback').mockImplementation(() => {});
    const setSuspended = vi.spyOn(engine, 'setSuspended');
    engine.stateMachine._state = 'playing';
    const handlers = new Map<string, (e?: unknown) => void>();
    for (const target of [document, win] as any[]) {
      for (const [type, fn] of target.addEventListener.mock.calls) handlers.set(type, fn);
    }
    const fire = (type: string, e?: unknown) => handlers.get(type)!(e);
    const lifecycle: string[] = [];
    player.on('lifecycle', (e) => { lifecycle.push(e.state); });
    return { player, engine, reconnectNow, setSuspended, fire, lifecycle };
  }

  it('reports a back/forward-cache stay once, whether or not freeze and resume come with it', async () => {
    const s = setup();
    try {
      s.fire('pagehide', { persisted: false });
      expect(s.setSuspended).not.toHaveBeenCalled();

      s.fire('pagehide', { persisted: true });
      s.fire('freeze');
      expect(s.setSuspended.mock.calls).toEqual([[true]]);
      s.fire('resume');
      s.fire('pageshow', { persisted: true });
      expect(s.setSuspended.mock.calls).toEqual([[true], [false]]);
      expect(s.reconnectNow).toHaveBeenCalledTimes(1);
      expect(s.lifecycle).toEqual(['frozen', 'resumed']);

      s.fire('pagehide', { persisted: true });
      s.fire('pageshow', { persisted: true });
      expect(s.setSuspended.mock.calls.slice(2)).toEqual([[true], [false]]);
      expect(s.lifecycle).toEqual(['frozen', 'resumed', 'frozen', 'resumed']);
    } finally { await s.player.destroy(); }
  });

  it('a 6 s freeze reads as one 6 s pause, not as stall time', async () => {
    vi.useFakeTimers();
    const s = setup();
    try {
      s.engine._stats.recordFirstFrameRendered();
      vi.advanceTimersByTime(10_000);
      s.fire('freeze');
      vi.advanceTimersByTime(6_000);
      s.fire('resume');
      vi.advanceTimersByTime(4_000);
      expect(s.engine.stats).toMatchObject({ pauseCount: 1, totalPauseDurationMs: 6_000, stallTimeMs: 0 });

      // Nothing plays once ended: no pause.
      s.engine.stateMachine._state = 'ended';
      s.fire('freeze');
      vi.advanceTimersByTime(6_000);
      s.fire('resume');
      expect(s.engine.stats).toMatchObject({ pauseCount: 1, totalPauseDurationMs: 6_000 });
    } finally {
      await s.player.destroy();
      vi.useRealTimers();
    }
  });
});
