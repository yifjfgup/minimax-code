import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ResourceReconciler,
  type ResourceSnapshot,
  type ResourceSpec,
} from '../../../../../src/tui/controller/runtime/resource-reconciler.js';

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function resource(key = 'one') {
  return {
    key,
    read: vi.fn<ResourceSpec<number>['read']>(async () => ({ kind: 'present', value: 1 })),
    apply: vi.fn<ResourceSpec<number>['apply']>(),
    nextCheckMs: vi.fn<() => number | undefined>(() => undefined),
  };
}

describe('ResourceReconciler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces a burst into one trailing read without invalidating the slow result', async () => {
    const owner = new ResourceReconciler();
    const spec = resource();
    const first = Promise.withResolvers<ResourceSnapshot<number>>();
    spec.read.mockReturnValueOnce(first.promise);
    const sub = owner.watch(spec);
    sub.request('activation');
    await tick();
    for (let i = 0; i < 100; i++) sub.request('hint');
    await tick(30_000);
    expect(spec.read).toHaveBeenCalledTimes(1);
    expect(spec.read.mock.calls[0][0].aborted).toBe(false);
    first.resolve({ kind: 'present', value: 2 });
    await tick(1_000);
    expect(spec.apply.mock.calls.map(([value]) => value)).toEqual([
      { kind: 'present', value: 2 },
      { kind: 'present', value: 1 },
    ]);
    expect(spec.read).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('makes progress at a bounded rate under 30 seconds of continuous hints', async () => {
    const owner = new ResourceReconciler();
    const spec = resource();
    const sub = owner.watch(spec);
    for (let i = 0; i < 3_000; i++) {
      sub.request('hint');
      await tick(10);
      if (i === 49) expect(spec.apply.mock.calls.length).toBeGreaterThanOrEqual(2);
    }
    expect(spec.read.mock.calls.length).toBeGreaterThanOrEqual(120);
    expect(spec.read.mock.calls.length).toBeLessThanOrEqual(121);
    expect(spec.apply).toHaveBeenCalledTimes(spec.read.mock.calls.length);
    owner.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('respects nested foreground leases and waits for a non-cancellable read to settle', async () => {
    const owner = new ResourceReconciler();
    const spec = resource();
    const first = Promise.withResolvers<ResourceSnapshot<number>>();
    spec.read.mockReturnValueOnce(first.promise);
    const sub = owner.watch(spec);
    sub.request('activation');
    await tick();
    const end1 = sub.beginForeground();
    const end2 = sub.beginForeground();
    expect(spec.read.mock.calls[0][0].aborted).toBe(true);
    for (let i = 0; i < 100; i++) sub.request('focus');
    end1();
    end1();
    await tick(30_000);
    end2();
    await tick(30_000);
    expect(spec.read).toHaveBeenCalledTimes(1);
    first.resolve({ kind: 'absent' });
    await tick(1);
    expect(spec.read).toHaveBeenCalledTimes(2);
    expect(spec.apply).toHaveBeenCalledExactlyOnceWith({ kind: 'present', value: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retires stale local snapshots and cleans up retries on suspend, resume and stop', async () => {
    const owner = new ResourceReconciler();
    const spec = resource();
    const late = Promise.withResolvers<ResourceSnapshot<number>>();
    spec.read.mockReturnValueOnce(late.promise).mockRejectedValueOnce(new Error('busy'));
    const sub = owner.watch(spec);
    sub.request('initial');
    await tick();
    sub.invalidate();
    late.resolve({ kind: 'absent' });
    await tick(1);
    expect(spec.apply).not.toHaveBeenCalled();
    sub.request('hint');
    await tick();
    expect(vi.getTimerCount()).toBe(1);
    owner.suspend();
    expect(vi.getTimerCount()).toBe(0);
    sub.request('focus');
    await tick(30_000);
    expect(spec.read).toHaveBeenCalledTimes(2);
    owner.resume();
    owner.resume();
    await tick();
    expect(spec.apply).toHaveBeenCalledOnce();
    owner.dispose();
    owner.dispose();
    sub.request('late');
    expect(vi.getTimerCount()).toBe(0);
    expect(() => owner.watch(spec)).toThrow('disposed');
  });

  it('backs off even under hints, retries unknown and partial snapshots and resets on success', async () => {
    const failure = vi.fn();
    const owner = new ResourceReconciler(undefined, failure);
    const spec = resource();
    spec.read
      .mockResolvedValueOnce({ kind: 'unknown' })
      .mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValueOnce({ kind: 'partial', value: 3 })
      .mockResolvedValueOnce({ kind: 'unknown' })
      .mockResolvedValueOnce({ kind: 'unknown' })
      .mockResolvedValueOnce({ kind: 'absent' });
    const sub = owner.watch(spec);
    sub.request('activation');
    await tick();
    for (const delay of [1_000, 2_000, 4_000, 8_000, 8_000]) {
      const count = spec.read.mock.calls.length;
      sub.request('hint');
      await tick(delay - 1);
      expect(spec.read).toHaveBeenCalledTimes(count);
      await tick(1);
      expect(spec.read).toHaveBeenCalledTimes(count + 1);
    }
    expect(spec.apply.mock.calls.map(([v]) => v)).toEqual([
      { kind: 'partial', value: 3 },
      { kind: 'absent' },
    ]);
    expect(vi.getTimerCount()).toBe(0);
    spec.read.mockRejectedValueOnce(new Error('busy'));
    sub.request('hint');
    await tick(250);
    expect(failure.mock.calls).toEqual([[1], [2], [3], [4], [5], [1]]);
    await tick(1_000);
    expect(spec.read).toHaveBeenCalledTimes(8);
  });

  it('isolates replacement watches, old releases, late failures and application instances', async () => {
    const a = new ResourceReconciler();
    const b = new ResourceReconciler();
    const old = resource();
    const late = Promise.withResolvers<ResourceSnapshot<number>>();
    old.read.mockReturnValueOnce(late.promise);
    const oldSub = a.watch(old);
    oldSub.request('start');
    await tick();
    const finish = oldSub.beginForeground();
    const otherApp = resource();
    b.watch(otherApp).request('start');
    const current = resource();
    current.read.mockRejectedValueOnce(new Error('busy'));
    a.watch(current).request('activate again');
    await tick();
    late.reject(new Error('late'));
    finish();
    oldSub.invalidate();
    oldSub.dispose();
    oldSub.request('late');
    await tick(999);
    expect(old.apply).not.toHaveBeenCalled();
    expect(otherApp.apply).toHaveBeenCalledOnce();
    expect(current.read).toHaveBeenCalledOnce();
    await tick(1);
    expect(current.apply).toHaveBeenCalledOnce();
    a.dispose();
    b.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
