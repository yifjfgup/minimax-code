import type { GlobalThreadGoal } from '@mavis/shared/global-events';
import type { TuiGoalPort } from '../../../runtime/port.js';
import type { TuiThreadGoalEvent } from '../../../types/runtime-events.js';
import {
  parseTuiThreadGoalCommand,
  TUI_THREAD_GOAL_COMMAND_HELP,
} from '../../../application/thread-goal-command.js';
import { formatTuiActionFailure } from '../../../user-facing-failure.js';
import type { TuiComposerDraft, TuiComposerDraftSnapshot } from '../../features/composer/draft.js';
import { formatGoalSummary, type TuiGoalBanner } from '../../features/goal/banner.js';
import type { ResourceReconciler } from '../runtime/resource-reconciler.js';
import { TuiGoalSync } from './goal-sync.js';
import type { TuiSurfaceHost } from '../../shell/surface-host.js';
import type { Editor } from '../../widgets/editor/editor.js';

export type TuiGoalCommandDisposition = 'consumed' | 'retained';

export interface TuiGoalFlowOptions {
  readonly runtime: TuiGoalPort;
  readonly resources: ResourceReconciler;
  readonly currentSessionId: () => string | undefined;
  readonly ensureSessionId?: (onResolved: (id: string) => void) => Promise<string | undefined>;
  readonly banner: TuiGoalBanner;
  readonly composerDraft: TuiComposerDraft;
  readonly editor: Editor;
  readonly surfaceHost: TuiSurfaceHost;
  readonly append: (content: string, kind?: 'warning' | 'error') => void;
  readonly setHint: (message: string | undefined) => void;
  readonly onChanged: () => void;
  /**
   * Whether a response is still in flight for the active Session. Clearing or
   * pausing a Goal only stops future continuations, so the hint says how to
   * stop the current response instead of implying it already stopped.
   */
  readonly hasLiveRun?: () => boolean;
}

/** Suffix for Goal hints issued while a response is still running. */
export const TUI_GOAL_LIVE_RUN_HINT_SUFFIX =
  'The current response keeps running; press Esc to interrupt it.';

interface GoalOperation {
  target?: string;
  finish?: () => void;
}

export class TuiGoalFlow {
  private active?: TuiGoalSync;
  private creating?: GoalOperation;
  private disposed = false;
  private readonly retiredIds = new Set<string>();
  private readonly announcedCompletedGoalIds = new Set<string>();

  constructor(private readonly options: TuiGoalFlowOptions) {}

  async execute(rawArgs: string): Promise<TuiGoalCommandDisposition> {
    if (this.disposed) return 'consumed';
    const intent = parseTuiThreadGoalCommand(rawArgs);
    if (intent.kind === 'help') {
      this.options.append(TUI_THREAD_GOAL_COMMAND_HELP);
      return 'consumed';
    }
    if (intent.kind === 'error') {
      this.options.append(intent.message, 'warning');
      return 'retained';
    }
    const captured = this.options.composerDraft.capture();
    const operation: GoalOperation = { target: this.options.currentSessionId() };
    let scope: TuiGoalSync | undefined;

    try {
      let sessionId = operation.target;
      if (!sessionId && intent.kind === 'create') {
        // ensureSession can activate the Session and trigger hydration before it returns.
        this.creating = operation;
        sessionId = await this.options.ensureSessionId?.((id) => {
          operation.target = id;
        });
        if (
          this.creating !== operation ||
          this.disposed ||
          (operation.target && operation.target !== sessionId) ||
          this.options.currentSessionId() !== sessionId
        ) {
          return 'consumed';
        }
        this.creating = undefined;
      }
      if (!sessionId) {
        this.options.append(
          intent.kind === 'create'
            ? "Couldn't create a Session for this Goal. Retry after the Runtime recovers."
            : 'Start or resume a Session before managing its Goal.',
          'warning',
        );
        return 'retained';
      }
      if (!this.options.runtime.isGoalEnabled()) {
        this.reset();
        this.options.append('Thread Goal is disabled in the current Runtime.', 'warning');
        return 'retained';
      }
      scope = this.bind(sessionId);
      operation.finish ??= scope.reads.beginForeground();
      const before = scope.version;
      const result = await this.options.runtime.getGoal(sessionId);
      if (!this.isCurrent(scope)) return 'consumed';
      if (result && result.sessionId !== sessionId) throw new Error('Unexpected Goal Session.');
      const changed = scope.version !== before;
      const existing = changed ? scope.goal : result;
      if ((changed && existing?.goalId !== result?.goalId) || !scope.commit(existing)) {
        scope.reads.request('changed-during-command');
        this.options.append('The Goal changed. Check /goal before retrying.', 'warning');
        return 'retained';
      }
      if (intent.kind === 'create') {
        return await this.setObjective(
          sessionId,
          intent.objective,
          intent.tokenBudget,
          existing,
          scope,
          captured,
        );
      }
      if (!existing) {
        this.options.append('No Goal exists for the active Session.', 'warning');
        return 'consumed';
      }
      if (intent.kind === 'view') {
        this.options.append(formatGoalSummary(existing));
        return 'consumed';
      }
      if (intent.kind === 'budget') {
        const updated = await this.options.runtime.patchGoal(sessionId, {
          tokenBudget: intent.tokenBudget,
        });
        if (this.isCurrent(scope)) {
          scope.commit(updated);
          this.options.setHint(
            intent.tokenBudget === null ? 'Goal budget cleared.' : 'Goal budget updated.',
          );
          this.options.onChanged();
        }
        return 'consumed';
      }
      if (intent.kind === 'edit') {
        this.options.editor.setText(`/goal ${existing.objective}`);
        this.options.surfaceHost.setChatFocus(this.options.editor);
        this.options.setHint('Edit the Goal objective, then press Enter.');
        this.options.onChanged();
        return 'consumed';
      }
      if (intent.kind === 'clear') {
        await this.options.runtime.clearGoal(sessionId);
        if (this.isCurrent(scope)) {
          if (scope.goal?.goalId === existing.goalId) scope.commit(undefined);
          this.options.setHint(this.withLiveRunNotice('Goal cleared.'));
          this.options.onChanged();
        }
        return 'consumed';
      }
      if (intent.kind === 'resume' && existing.status === 'budget_limited') {
        this.options.append(
          'This Goal exhausted its execution budget. Clear it, then start a new Goal.',
          'warning',
        );
        return 'consumed';
      }
      const status = intent.kind === 'pause' ? 'paused' : 'active';
      const updated = await this.options.runtime.patchGoal(sessionId, { status });
      if (this.isCurrent(scope)) {
        scope.commit(updated);
        this.options.setHint(
          status === 'paused' ? this.withLiveRunNotice('Goal paused.') : 'Goal resumed.',
        );
        this.options.onChanged();
      }
      return 'consumed';
    } catch (error) {
      if (this.disposed || (scope && !this.isCurrent(scope))) return 'consumed';
      if (
        !scope &&
        intent.kind === 'create' &&
        this.options.currentSessionId() !== operation.target
      ) {
        return 'consumed';
      }
      scope?.reads.request('command-failed');
      this.appendFailure(error);
      return 'retained';
    } finally {
      if (this.creating === operation) this.creating = undefined;
      operation.finish?.();
    }
  }

  private withLiveRunNotice(message: string): string {
    return this.options.hasLiveRun?.() ? `${message} ${TUI_GOAL_LIVE_RUN_HINT_SUFFIX}` : message;
  }

  async resumeBlocked(): Promise<'not-blocked' | 'resumed' | 'failed'> {
    const goal = this.options.banner.getGoal();
    const sessionId = this.options.currentSessionId();
    if (
      this.disposed ||
      !goal ||
      goal.status !== 'blocked' ||
      !sessionId ||
      goal.sessionId !== sessionId
    ) {
      return 'not-blocked';
    }
    const scope = this.bind(sessionId);
    const finish = scope.reads.beginForeground();
    try {
      const updated = await this.options.runtime.patchGoal(sessionId, { status: 'active' });
      if (this.isCurrent(scope)) {
        scope.commit(updated);
        this.options.setHint('Goal resumed.');
        this.options.onChanged();
      }
      return 'resumed';
    } catch (error) {
      if (this.isCurrent(scope)) {
        scope.reads.request('resume-failed');
        this.appendFailure(error);
      }
      return 'failed';
    } finally {
      finish();
    }
  }

  // Enqueue only. A slow Goal port must not block the event stream or Session activation.
  refresh(sessionId = this.options.currentSessionId(), reason = 'activation'): void {
    if (this.disposed || sessionId !== this.options.currentSessionId()) return;
    if (!sessionId) {
      if (this.active) this.reset();
      return;
    }
    this.bind(sessionId).reads.request(reason);
  }

  private bind(sessionId: string): TuiGoalSync {
    if (this.active?.sessionId === sessionId) return this.active;
    if (this.active) this.reset();
    const scope = new TuiGoalSync(
      sessionId,
      this.options,
      this.retiredIds,
      this.announcedCompletedGoalIds,
    );
    this.active = scope;
    if (this.creating?.target === sessionId) {
      this.creating.finish = scope.reads.beginForeground();
    }
    return scope;
  }

  reset(): void {
    this.creating = undefined;
    this.active?.reads.dispose();
    this.active = undefined;
    if (this.options.banner.getGoal()) {
      this.options.banner.setGoal(undefined);
      this.options.onChanged();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.creating = undefined;
    this.active?.reads.dispose();
    this.active = undefined;
  }

  project(event: TuiThreadGoalEvent): void {
    if (this.disposed || event.sessionId !== this.options.currentSessionId()) return;
    if (event.type === 'thread_goal.updated' && event.goal.sessionId !== event.sessionId) return;
    const scope = this.bind(event.sessionId);
    try {
      if (!this.options.runtime.isGoalEnabled()) {
        this.reset();
        return;
      }
    } catch {
      scope.reads.request('unavailable');
      return;
    }
    scope.project(event);
  }

  private async setObjective(
    sessionId: string,
    objective: string,
    tokenBudget: number | null | undefined,
    existing: GlobalThreadGoal | undefined,
    scope: TuiGoalSync,
    captured: TuiComposerDraftSnapshot,
  ): Promise<TuiGoalCommandDisposition> {
    if (existing && existing.status !== 'complete') {
      if (captured.attachments.length > 0) {
        this.options.append(
          'Goal kickoff attachments are immutable. Remove the attachments to edit this Goal, or clear it and start a new Goal.',
          'warning',
        );
        return 'retained';
      }
      const updated = await this.options.runtime.patchGoal(sessionId, {
        objective,
        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
      });
      if (this.isCurrent(scope)) {
        scope.commit(updated);
        this.options.setHint('Goal objective updated.');
        this.options.onChanged();
      }
      return 'consumed';
    }

    const { composerDraft } = this.options;
    composerDraft.reserveSubmission(captured);
    let created: GlobalThreadGoal;
    try {
      created = await this.options.runtime.createGoal({
        sessionId,
        objective,
        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
        ...(captured.attachments.length > 0 ? { attachments: captured.attachments } : {}),
      });
    } catch (error) {
      if (this.isCurrent(scope)) composerDraft.restoreSubmission(captured);
      else await composerDraft.releaseReservedSubmission(captured);
      throw error;
    }
    if (!this.isCurrent(scope)) {
      await composerDraft.releaseReservedSubmission(captured);
      return 'consumed';
    }
    scope.commit(created);
    this.options.setHint('Goal started.');
    this.options.onChanged();
    await composerDraft.completeSubmission(captured).catch((error: unknown) => {
      if (!this.isCurrent(scope)) return;
      this.options.append(
        formatTuiActionFailure(error, {
          summary: "Couldn't clean up the submitted Goal attachments.",
          nextStep: 'The Goal was still created.',
        }),
        'warning',
      );
    });
    return 'consumed';
  }

  private isCurrent(scope: TuiGoalSync): boolean {
    return this.active === scope && scope.sessionId === this.options.currentSessionId();
  }

  private appendFailure(error: unknown): void {
    this.options.append(
      formatTuiActionFailure(error, {
        summary: "Couldn't update the Goal.",
        nextStep: 'Retry /goal after the Runtime recovers.',
        preservation: 'Your draft is preserved.',
      }),
      'error',
    );
  }
}
