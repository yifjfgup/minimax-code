import type { GlobalThreadGoal } from '@mavis/shared/global-events';
import type { TuiGoalPort } from '../../../runtime/port.js';
import type { TuiThreadGoalEvent } from '../../../types/runtime-events.js';
import { formatGoalCompletionReceipt, type TuiGoalBanner } from '../../features/goal/banner.js';
import type { ResourceReconciler, ResourceSubscription } from '../runtime/resource-reconciler.js';

interface GoalSyncOptions {
  readonly resources: ResourceReconciler;
  readonly runtime: TuiGoalPort;
  readonly currentSessionId: () => string | undefined;
  readonly banner: TuiGoalBanner;
  readonly onChanged: () => void;
  readonly append: (message: string) => void;
}

const CHECK_VISIBLE_MS = 2_000;

/** One active Session projection. Runtime reads are authoritative across Goal identities. */
export class TuiGoalSync {
  readonly reads: ResourceSubscription;
  private latest: GlobalThreadGoal | undefined;
  private pendingCompletion: string | undefined;
  private revision = 0;

  constructor(
    readonly sessionId: string,
    private readonly options: GoalSyncOptions,
    private readonly retired: Set<string>,
    private readonly announced: Set<string>,
  ) {
    const { runtime, banner, resources } = options;
    this.latest = banner.getGoal();
    this.reads = resources.watch<GlobalThreadGoal | 'disabled'>({
      key: `goal:${sessionId}`,
      read: async () => {
        if (!runtime.isGoalEnabled()) return { kind: 'present', value: 'disabled' };
        const value = await runtime.getGoal(sessionId);
        if (value === undefined) return { kind: 'absent' };
        if (this.isObsolete(value)) return { kind: 'unknown' };
        return { kind: 'present', value };
      },
      apply: (snapshot) => {
        if (options.currentSessionId() !== sessionId || snapshot.kind === 'partial') return;
        const goal = snapshot.kind === 'present' ? snapshot.value : undefined;
        if (goal === 'disabled') {
          this.latest = undefined;
          this.display(undefined);
          return;
        }
        this.accept(goal);
        if (goal?.status === 'complete' && this.pendingCompletion === goal.goalId) {
          this.announce(goal);
        }
        this.pendingCompletion = undefined;
      },
      nextCheckMs: () => (banner.getGoal() ? CHECK_VISIBLE_MS : undefined),
    });
  }

  get version(): number {
    return this.revision;
  }

  get goal(): GlobalThreadGoal | undefined {
    return this.latest;
  }

  private isObsolete(goal: GlobalThreadGoal): boolean {
    return (
      goal.sessionId !== this.sessionId ||
      this.retired.has(goal.goalId) ||
      (this.latest?.goalId === goal.goalId && goal.updatedAt < this.latest.updatedAt)
    );
  }

  /** Local facts fence older background reads. Merely requesting a read never does. */
  commit(goal: GlobalThreadGoal | undefined): boolean {
    if (goal && this.isObsolete(goal)) {
      this.reads.request('conflict');
      return false;
    }
    if (this.accept(goal)) this.reads.invalidate();
    return true;
  }

  project(event: TuiThreadGoalEvent): void {
    const previous = this.latest;
    if (event.type === 'thread_goal.cleared') {
      if (this.retired.has(event.goalId)) return;
      this.retired.add(event.goalId);
      if (previous?.goalId === event.goalId) this.commit(undefined);
      else this.reads.invalidate();
      // A clear proves one ID ended. A replacement may already exist in this Session.
      this.reads.request('cleared');
      return;
    }
    const { goal } = event;
    if (this.isObsolete(goal)) return;
    if (previous && previous.goalId !== goal.goalId) {
      // Timestamps only order decisions within one Goal. Never flash an ambiguous replacement.
      if (goal.status === 'complete') this.pendingCompletion = goal.goalId;
      this.reads.request('identity');
      return;
    }
    if (previous?.status === 'complete' && goal.status !== 'complete') return;
    if (previous && goal.updatedAt === previous.updatedAt && previous.status !== 'complete') {
      // Execution waits can change without advancing the decision epoch.
      if (goal.status === 'complete') this.pendingCompletion = goal.goalId;
      if (!this.options.banner.matches(goal)) this.reads.request('same-epoch');
      return;
    }
    this.commit(goal);
    if (goal.status === 'complete') this.announce(goal);
  }

  private accept(goal: GlobalThreadGoal | undefined): boolean {
    const previous = this.latest;
    if (previous && previous.goalId !== goal?.goalId) this.retired.add(previous.goalId);
    this.latest = goal;
    const changed = this.display(goal?.status === 'complete' ? undefined : goal);
    if (!changed && previous?.updatedAt === goal?.updatedAt && previous?.goalId === goal?.goalId) {
      return false;
    }
    this.revision++;
    return true;
  }

  private display(goal: GlobalThreadGoal | undefined): boolean {
    if (this.options.banner.matches(goal)) return false;
    this.options.banner.setGoal(goal);
    this.options.onChanged();
    return true;
  }

  private announce(goal: GlobalThreadGoal): void {
    if (this.announced.has(goal.goalId)) return;
    this.announced.add(goal.goalId);
    this.options.append(formatGoalCompletionReceipt(goal));
  }
}
