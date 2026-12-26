import type { AbortSessionReq } from '@mavis/local-runtime-v2/cli-service';
import type {
  ListTuiSessionPageInput,
  TuiDelegatedAgent,
  TuiDelegatedWaitingReason,
  TuiDelegationSnapshot,
  TuiDelegationStopOptions,
  TuiDelegationStopReceipt,
  TuiDispatchedTaskQuery,
  TuiDispatchedTaskSession,
  TuiSession,
  TuiSessionPage,
} from '../port.js';
import { BUNNY_ASSIGNMENT_PURPOSE_PREFIX } from '@mavis/shared/bunny-assignment-purpose';
import { BUNNY_TUI_AGENT_NAME, MINIMAX_CODE_DEFAULT_AGENT_NAME } from '../../product-context.js';
import {
  collectTuiDelegatedSessions,
  isActiveTuiDelegatedAgent,
  canAwaitTuiDecision,
  toTuiDelegatedAgent,
  type TuiDelegatedSessionMember,
  type TuiDispatchedTaskAssigners,
} from '../delegation.js';

const DELEGATION_PAGE_SIZE = 200;
const MAX_DELEGATION_PAGES = 20;
const MAX_STOP_PASSES = 3;
/**
 * How many times the dispatched-task read may widen its own assigner set. Each
 * round discovers the tasks of the Sessions the previous round found, so a
 * coordinator that dispatched work which dispatched work is still reached; the
 * bound only stops a pathological graph from looping for ever.
 */
const MAX_DISPATCH_ROUNDS = 8;
/**
 * How many members a single snapshot may probe for a pending decision. A blocked
 * Session stays blocked until the user answers, so the probe is ordered by recency and
 * a long finished history cannot make the check unbounded.
 */
const MAX_WAITING_PROBES = 64;

export interface TuiDelegationAccessOptions {
  /** Optional storage hint. Always scope to the selected task graph before loading a body. */
  listPendingQuestionnaireSessionIds?(): Promise<readonly string[] | undefined>;
  /** Agent the TUI is currently driving; its Session tree is always read. */
  defaultAgentName: string;
  listSessionPage(input: ListTuiSessionPageInput): Promise<TuiSessionPage>;
  abortSession(req: AbortSessionReq): Promise<boolean>;
  /**
   * Pending questionnaire for one Session, or `undefined` when it has none. Optional so
   * hosts without the interaction surface keep working; without it a blocked Session
   * still reads as settled.
   */
  getPendingQuestionnaire?(
    agentName: string,
    sessionId: string,
  ): Promise<{ readonly id: string; readonly responseMode?: 'sync' | 'async' } | undefined>;
  /** Every pending tool approval, so one call covers all members. */
  listPendingPermissions?(): Promise<readonly { readonly sessionId?: string }[]>;
  /** Reads tasks dispatched by coordinator Sessions from the Runtime task graph. */
  listDispatchedTaskSessions?(
    query: TuiDispatchedTaskQuery,
  ): Promise<readonly TuiDispatchedTaskSession[]>;
}

type MemberDecision = TuiDelegatedWaitingReason | 'async-questionnaire';

export interface TuiDelegationSnapshotOptions {
  readonly probeWaiting?: boolean;
}

export class TuiDelegationAccess {
  constructor(private readonly options: TuiDelegationAccessOptions) {}

  async getSnapshot(
    rootSessionId: string,
    options: TuiDelegationSnapshotOptions = {},
  ): Promise<TuiDelegationSnapshot> {
    const { sessions, assigners } = await this.listAllSessions(rootSessionId);
    const collected = collectTuiDelegatedSessions(sessions, rootSessionId, assigners);
    // Only Bunny projects decisions from dispatched Tasks onto the coordinator.
    const waitingReasons =
      options.probeWaiting === false || this.options.defaultAgentName !== BUNNY_TUI_AGENT_NAME
        ? new Map<string, MemberDecision>()
        : await this.resolveWaitingReasons(collected);
    const members = collected.map((member) => {
      const decision = waitingReasons.get(member.session.sessionId);
      return decision === 'async-questionnaire'
        ? { ...toTuiDelegatedAgent(member), pendingAsyncQuestion: true }
        : toTuiDelegatedAgent(member, decision);
    });
    return { schemaVersion: 1, rootSessionId, members };
  }

  async stop(
    rootSessionId: string,
    options: TuiDelegationStopOptions = {},
  ): Promise<TuiDelegationStopReceipt> {
    const { targetSessionId } = options;
    const failedSessionIds = new Set<string>();
    const inactiveSessionIds = new Set<string>();
    const stoppedSessionIds = new Set<string>();
    const inScope = (snapshot: TuiDelegationSnapshot) =>
      targetSessionId === undefined
        ? snapshot.members
        : collectDelegatedSubtree(snapshot.members, targetSessionId);
    let rootStopped = false;
    let initial: TuiDelegationSnapshot;
    if (targetSessionId === undefined) {
      rootStopped =
        (await this.abort(rootSessionId, failedSessionIds, inactiveSessionIds)) === 'stopped';
      initial = await this.getSnapshot(rootSessionId, { probeWaiting: false });
    } else {
      // Only a member of this root's tree may be stopped through it, never an arbitrary Session.
      initial = await this.getSnapshot(rootSessionId, { probeWaiting: false });
      const target = initial.members.find(({ sessionId }) => sessionId === targetSessionId);
      if (!target) {
        throw new Error(
          `Session ${targetSessionId} is not a delegated agent of root Session ${rootSessionId}.`,
        );
      }
      // The Runtime answers an abort of a Session with no running Turn with success, so a
      // finished target would read as stopped by this call.
      if (
        isActiveTuiDelegatedAgent(target) &&
        (await this.abort(targetSessionId, failedSessionIds, inactiveSessionIds)) === 'stopped'
      ) {
        stoppedSessionIds.add(targetSessionId);
      }
    }
    let pending = inScope(initial).filter(isActiveTuiDelegatedAgent);

    for (let pass = 0; pass < MAX_STOP_PASSES; pass += 1) {
      for (const member of pending) {
        if (stoppedSessionIds.has(member.sessionId)) continue;
        if (
          (await this.abort(member.sessionId, failedSessionIds, inactiveSessionIds)) === 'stopped'
        ) {
          stoppedSessionIds.add(member.sessionId);
        }
      }
      const refreshed = await this.getSnapshot(rootSessionId, { probeWaiting: false });
      pending = inScope(refreshed).filter(
        (member) => isActiveTuiDelegatedAgent(member) && !stoppedSessionIds.has(member.sessionId),
      );
      if (pending.length === 0) break;
    }

    const final = await this.getSnapshot(rootSessionId, { probeWaiting: false });
    return {
      schemaVersion: 1,
      rootSessionId,
      ...(targetSessionId === undefined ? {} : { targetSessionId }),
      rootStopped,
      stoppedSessionIds: [...stoppedSessionIds],
      activeSessionIds: inScope(final)
        .filter(isActiveTuiDelegatedAgent)
        .filter(
          ({ sessionId }) =>
            !stoppedSessionIds.has(sessionId) && !inactiveSessionIds.has(sessionId),
        )
        .map(({ sessionId }) => sessionId),
      failedSessionIds: [...failedSessionIds],
    };
  }

  /** Combines Agent session trees with Bunny's task-graph and purpose-prefix reads. */
  private async listAllSessions(
    rootSessionId: string,
  ): Promise<{ sessions: TuiSession[]; assigners: TuiDispatchedTaskAssigners }> {
    const agentNames = new Set([this.options.defaultAgentName, MINIMAX_CODE_DEFAULT_AGENT_NAME]);
    const reads = [
      ...[...agentNames].map((agentName) => this.listAgentSessions(agentName)),
      ...(this.options.defaultAgentName === BUNNY_TUI_AGENT_NAME
        ? [this.listDispatchedTaskSessions()]
        : []),
      ...(this.options.defaultAgentName === BUNNY_TUI_AGENT_NAME &&
      this.options.listDispatchedTaskSessions
        ? [this.listDispatchedTaskSessionsFromGraph(rootSessionId)]
        : []),
    ];
    const results = await Promise.all(reads.map(readSessions));
    const first = results[0];
    if (first !== undefined && isFailedRead(first) && results.every(isFailedRead)) {
      throw first.error;
    }
    const sessions: TuiSession[] = [];
    const assigners = new Map<string, string>();
    const seen = new Map<string, number>();
    for (const result of results) {
      if (isFailedRead(result)) continue;
      for (const [sessionId, assignerSessionId] of result.assigners ?? []) {
        assigners.set(sessionId, assignerSessionId);
      }
      for (const session of result.sessions) {
        const index = seen.get(session.sessionId);
        if (index !== undefined) {
          // Graph reads carry closure facts that the ordinary Session DTO cannot represent.
          if (result.assigners?.has(session.sessionId)) sessions[index] = session;
          continue;
        }
        seen.set(session.sessionId, sessions.length);
        sessions.push(session);
      }
    }
    return { sessions, assigners };
  }

  private async listAgentSessions(agentName: string): Promise<SessionReadPayload> {
    return { sessions: await this.listPagedSessions({ agentName, allAgents: true }) };
  }

  private async listDispatchedTaskSessions(): Promise<SessionReadPayload> {
    return {
      sessions: await this.listPagedSessions({
        allAgents: false,
        anyAgent: true,
        includePurposePrefix: BUNNY_ASSIGNMENT_PURPOSE_PREFIX,
      }),
    };
  }

  private async listDispatchedTaskSessionsFromGraph(
    rootSessionId: string,
  ): Promise<SessionReadPayload> {
    const list = this.options.listDispatchedTaskSessions;
    const assigners = new Map<string, string>();
    if (!list) return { sessions: [], assigners };
    const sessions: TuiSession[] = [];
    const seen = new Set<string>();
    let frontier = [rootSessionId];
    const queried = new Set<string>();
    for (let round = 0; round < MAX_DISPATCH_ROUNDS && frontier.length; round += 1) {
      for (const id of frontier) queried.add(id);
      const tasks = await list({ assignerSessionIds: frontier });
      const next = new Set<string>();
      for (const task of tasks) {
        const { sessionId } = task.session;
        if (!seen.has(sessionId)) {
          seen.add(sessionId);
          sessions.push(task.session);
        }
        assigners.set(sessionId, task.assignerSessionId);
        if (!queried.has(sessionId)) next.add(sessionId);
      }
      frontier = [...next];
    }
    return { sessions, assigners };
  }

  private async listPagedSessions(scope: ListTuiSessionPageInput): Promise<TuiSession[]> {
    const sessions: TuiSession[] = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < MAX_DELEGATION_PAGES; pageIndex += 1) {
      const page = await this.options.listSessionPage({
        ...scope,
        includeArchived: true,
        includeHidden: true,
        limit: DELEGATION_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      });
      sessions.push(...page.sessions);
      if (!page.hasMore || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return sessions;
  }

  /**
   * Which members are blocked on the user right now.
   *
   * A sync ask holds the Worker's Turn open. The active-run status alone cannot
   * distinguish an approval from a question or tell the picker where to route it.
   */
  private async resolveWaitingReasons(
    members: readonly TuiDelegatedSessionMember[],
  ): Promise<Map<string, MemberDecision>> {
    const reasons = new Map<string, MemberDecision>();
    const probe = this.options.getPendingQuestionnaire;
    const listPermissions = this.options.listPendingPermissions;
    if (!probe && !listPermissions) return reasons;

    if (listPermissions) {
      const permissions = await listPermissions().catch(() => []);
      for (const request of permissions) {
        if (request.sessionId) reasons.set(request.sessionId, 'permission');
      }
    }
    if (!probe) return reasons;

    const ids = await this.options.listPendingQuestionnaireSessionIds?.().catch(() => undefined);
    const pending = ids && new Set(ids);
    if (pending?.size === 0) return reasons;
    const candidates = members
      .filter(
        ({ session }) =>
          (!pending || pending.has(session.sessionId)) &&
          !reasons.has(session.sessionId) &&
          !session.assignmentCompletionState,
      )
      .map((member) => ({ session: member.session, status: toTuiDelegatedAgent(member).status }))
      .filter(({ status }) => canAwaitTuiDecision(status));
    if (!pending) {
      candidates.sort(
        (left, right) =>
          Number(right.status === 'running') - Number(left.status === 'running') ||
          updatedAtMs(right.session) - updatedAtMs(left.session),
      );
      candidates.splice(MAX_WAITING_PROBES);
    }
    await Promise.all(
      candidates.map(async ({ session, status }) => {
        const agentName = session.agentName ?? this.options.defaultAgentName;
        const request = await probe(agentName, session.sessionId).catch(() => undefined);
        if (!request) return;
        reasons.set(
          session.sessionId,
          status === 'running' && request.responseMode === 'async'
            ? 'async-questionnaire'
            : 'questionnaire',
        );
      }),
    );
    return reasons;
  }

  private async abort(
    sessionId: string,
    failedSessionIds: Set<string>,
    inactiveSessionIds: Set<string>,
  ): Promise<'stopped' | 'inactive' | 'failed'> {
    try {
      if (await this.options.abortSession({ id: sessionId, reason: 'user_stop' })) {
        inactiveSessionIds.delete(sessionId);
        failedSessionIds.delete(sessionId);
        return 'stopped';
      }
      inactiveSessionIds.add(sessionId);
      return 'inactive';
    } catch {
      failedSessionIds.add(sessionId);
      return 'failed';
    }
  }
}

/** The target member and every member delegated below it, in snapshot order. */
function collectDelegatedSubtree(
  members: readonly TuiDelegatedAgent[],
  targetSessionId: string,
): TuiDelegatedAgent[] {
  const subtree = new Set([targetSessionId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const member of members) {
      if (subtree.has(member.sessionId) || !subtree.has(member.parentSessionId)) continue;
      subtree.add(member.sessionId);
      changed = true;
    }
  }
  return members.filter(({ sessionId }) => subtree.has(sessionId));
}

/** What one candidate source contributes: the Sessions it read, and who dispatched them. */
interface SessionReadPayload {
  readonly sessions: readonly TuiSession[];
  readonly assigners?: TuiDispatchedTaskAssigners;
}

type SessionReadResult = SessionReadPayload | { readonly error: unknown };

function isFailedRead(result: SessionReadResult): result is { readonly error: unknown } {
  return 'error' in result;
}

/** One candidate source, isolated so its failure cannot discard the others. */
async function readSessions(read: Promise<SessionReadPayload>): Promise<SessionReadResult> {
  try {
    return await read;
  } catch (error) {
    return { error };
  }
}

/** Recency ordering for the pending-decision probe; a non-numeric timestamp sorts oldest. */
function updatedAtMs(session: TuiSession): number {
  const value = session.updatedAt;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
