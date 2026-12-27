export type ResourceSnapshot<T> =
  | { kind: 'present'; value: T }
  | { kind: 'absent' }
  | { kind: 'partial'; value: T }
  | { kind: 'unknown' };

export interface ResourceSpec<T> {
  readonly key: string;
  read(signal: AbortSignal): Promise<ResourceSnapshot<T>>;
  /** Apply synchronously. Only a complete snapshot can establish absence. */
  apply(snapshot: Exclude<ResourceSnapshot<T>, { kind: 'unknown' }>): void;
  nextCheckMs(): number | undefined;
}

export interface ResourceSubscription {
  request(reason: string): void;
  invalidate(): void;
  beginForeground(): () => void;
  dispose(): void;
}

interface Clock {
  now(): number;
  schedule(ms: number, callback: () => void): () => void;
}

const systemClock: Clock = {
  now: () => performance.now(),
  schedule(ms, callback) {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

interface Entry extends ResourceSubscription {
  suspend(): void;
}

const MIN_GAP_MS = 250;
const MAX_BACKOFF_MS = 8_000;

/** One owner per Runtime binding. Each watch has its own clock deadline and in-flight slot. */
export class ResourceReconciler {
  private readonly entries = new Map<string, Entry>();
  private suspended = false;
  private disposed = false;

  constructor(
    private readonly clock: Clock = systemClock,
    private readonly onFailure?: (consecutiveFailures: number) => void,
  ) {}

  watch<T>(spec: ResourceSpec<T>): ResourceSubscription {
    if (this.disposed) throw new Error('Cannot watch a disposed reconciler.');
    this.entries.get(spec.key)?.dispose();
    let version = 0;
    let foreground = 0;
    let dirty = false;
    let failures = 0;
    let notBefore = 0;
    let flight: AbortController | undefined;
    let timer: { due: number; cancel: () => void } | undefined;
    const current = () => this.entries.get(spec.key) === entry;
    const cancel = () => {
      timer?.cancel();
      timer = undefined;
    };
    const schedule = () => {
      if (!current() || this.suspended || foreground || flight) return;
      const interval = dirty || failures ? 0 : spec.nextCheckMs();
      if (interval === undefined) return cancel();
      const now = this.clock.now();
      const due = Math.max(notBefore, now + interval);
      // Keep an earlier deadline even when hints arrive continuously.
      if (timer && timer.due <= due) return;
      cancel();
      const next = {
        due,
        cancel: this.clock.schedule(due - now, () => {
          if (timer !== next) return;
          timer = undefined;
          void read();
        }),
      };
      timer = next;
    };
    const read = async () => {
      dirty = false;
      const revision = version;
      const controller = new AbortController();
      flight = controller;
      notBefore = this.clock.now() + MIN_GAP_MS;
      const valid = () => current() && !this.suspended && !foreground && version === revision;
      let retry = true;
      try {
        const result = await spec.read(controller.signal);
        if (!valid() || result.kind === 'unknown') return;
        spec.apply(result);
        retry = result.kind === 'partial';
      } catch {
        // Unavailable is not an authoritative empty snapshot.
      } finally {
        // A port that ignores cancellation still owns the slot until it really settles.
        if (flight === controller) flight = undefined;
        if (valid()) {
          failures = retry ? failures + 1 : 0;
          if (retry) {
            notBefore = this.clock.now() + Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** (failures - 1));
            try {
              this.onFailure?.(failures);
            } catch {
              // Diagnostics must not affect recovery.
            }
          }
        }
        schedule();
      }
    };
    const invalidate = () => {
      version++;
      failures = 0;
      notBefore = 0;
      flight?.abort();
      cancel();
    };
    const entry: Entry = {
      request: () => {
        if (!current()) return;
        dirty = true;
        schedule();
      },
      invalidate: () => {
        if (!current()) return;
        invalidate();
        schedule();
      },
      beginForeground: () => {
        if (!current()) return () => {};
        foreground++;
        if (flight) dirty = true;
        invalidate();
        let finished = false;
        return () => {
          if (finished || !current()) return;
          finished = true;
          foreground--;
          schedule();
        };
      },
      suspend: invalidate,
      dispose: () => {
        if (!current()) return;
        this.entries.delete(spec.key);
        invalidate();
      },
    };
    this.entries.set(spec.key, entry);
    return entry;
  }

  suspend(): void {
    if (this.suspended) return;
    this.suspended = true;
    for (const entry of this.entries.values()) entry.suspend();
  }

  resume(): void {
    if (!this.suspended) return;
    this.suspended = false;
    for (const entry of this.entries.values()) entry.request('resume');
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) entry.dispose();
  }
}
