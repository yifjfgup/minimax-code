import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeLocalRuntimeDb, withLocalRuntimeDb } from '../../src/persistence/db.js';
import { LocalQuestionnaireService } from '../../src/questionnaire/service.js';
import { SqliteQuestionnaireRequestStore } from '../../src/questionnaire/sqlite-questionnaire-request-store.js';
import type { QuestionnaireRequestRecord } from '../../src/questionnaire/store.js';

const owner = { agentName: 'mavis', sessionId: 'worker' };
const target = { agentName: 'mavis', requestId: 'ask' };
function pending(responseMode?: 'sync' | 'async'): QuestionnaireRequestRecord {
  return {
    ...owner,
    requestId: 'ask',
    createdAt: Date.now(),
    status: 'pending',
    request: {
      schemaVersion: 2,
      id: 'ask',
      mode: 'questionnaire',
      responseMode,
      requester: { ...owner, runId: 'turn', toolCallId: 'call' },
      presentation: { replaceComposer: true, showProgress: true, allowBackNavigation: true },
      steps: [
        {
          id: 'format',
          question: 'Which format?',
          selectionMode: 'single',
          options: [
            { id: 'md', label: 'Markdown' },
            { id: 'text', label: 'Plain text' },
          ],
          allowOther: true,
          otherPlaceholder: 'Others...',
          required: true,
        },
      ],
    },
  };
}

function answer(id: string) {
  return {
    ...target,
    reply: {
      schemaVersion: 2 as const,
      requestId: 'ask',
      submittedAt: Date.now(),
      answers: [{ stepId: 'format', selectedOptionIds: [id], selectedOther: false }],
    },
  };
}

describe('questionnaire ownership on shared storage', () => {
  let dataDir: string;
  let store: SqliteQuestionnaireRequestStore;
  const submit = vi.fn(async () => undefined);
  function client() {
    return new LocalQuestionnaireService({
      store,
      nowMs: Date.now,
      primaryAgentName: 'mavis',
      getSessionById: async () => owner as never,
      configGetter: () => ({}) as never,
      conversation: { ingress: { submit } } as never,
      emitBusEvent: vi.fn(),
    });
  }
  beforeEach(async () => {
    submit.mockClear();
    dataDir = await mkdtemp(join(tmpdir(), 'questionnaire-ownership-'));
    store = new SqliteQuestionnaireRequestStore(dataDir);
  });
  afterEach(async () => {
    closeLocalRuntimeDb(dataDir);
    await rm(dataDir, { recursive: true, force: true });
  });

  it('only the first of two simultaneous legacy answers can resume the Worker', async () => {
    await store.upsert(pending());
    const results = await Promise.allSettled([
      client().reply(answer('md')),
      client().reply(answer('text')),
    ]);
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionId: 'worker',
        source: 'questionnaire',
        dedupeKey: 'questionnaire-reply:ask',
      }),
    );
    const winner = results[0].status === 'fulfilled' ? 'md' : 'text';
    expect((await store.get('ask'))?.replyPayload?.answers[0].selectedOptionIds).toEqual([winner]);
  });

  it.each(['sync', 'async'] as const)(
    'leaves a Desktop %s question to its owning runtime',
    async (mode) => {
      await store.upsert(pending(mode));
      const runtime = client();
      expect((await runtime.getPending(owner))?.request.responseMode).toBe(mode);
      await expect(runtime.reply(answer('md'))).rejects.toMatchObject({
        code: 'QUESTIONNAIRE_OWNER_REQUIRED',
      });
      await expect(runtime.dismiss(target)).rejects.toMatchObject({
        code: 'QUESTIONNAIRE_OWNER_REQUIRED',
      });
      expect((await store.get('ask'))?.status).toBe('pending');
      expect(submit).not.toHaveBeenCalled();
    },
  );

  it('keeps legacy startup from expiring, replaying or injecting Desktop work', async () => {
    const now = Date.now();
    const record = { ...pending('sync'), createdAt: now - 100_000 };
    await store.upsert(record);
    // The SQLite recovery queries normally join the owning session. Supply the
    // joined records here so the test never needs an existing client profile.
    vi.spyOn(store, 'findAllPendingForRecovery').mockResolvedValue([record, pending()]);
    vi.spyOn(store, 'findAnsweredPendingInject').mockResolvedValue([
      {
        ...pending('async'),
        status: 'answered',
        answeredAt: now,
        replyPayload: answer('md').reply,
      },
    ]);
    const result = await client().recoverOnStartup({ ttlMs: 10_000 });
    expect(result).toEqual({ expired: 0, reemitted: 1, reinjected: 0 });
    expect((await store.get('ask'))?.status).toBe('pending');
    expect(submit).not.toHaveBeenCalled();
  });

  it('does not retire or auto-answer a Goal owned by a live Desktop tool', async () => {
    const record = pending('sync');
    record.request = {
      ...record.request,
      goalId: 'goal',
      purpose: 'goal',
      expiresAt: Date.now() - 1000,
    };
    await store.upsert(record);
    const service = client();
    await service.autoReply(record.requestId);
    expect((await store.get(record.requestId))?.status).toBe('pending');
    expect(await service.retireGoalQuestionnaire('worker', 'goal')).toBe(false);
    expect((await store.get(record.requestId))?.status).toBe('pending');
    expect(submit).not.toHaveBeenCalled();
  });

  it('respects a Desktop response_mode column even without a copy in JSON', async () => {
    await store.upsert(pending());
    withLocalRuntimeDb(dataDir, (db) => {
      db.exec('ALTER TABLE questionnaire_requests ADD COLUMN response_mode TEXT');
      db.prepare(
        "UPDATE questionnaire_requests SET response_mode = 'sync' WHERE request_id = ?",
      ).run('ask');
    });
    const runtime = client();
    expect((await runtime.getPending(owner))?.request.responseMode).toBe('sync');
    await expect(runtime.reply(answer('md'))).rejects.toMatchObject({
      code: 'QUESTIONNAIRE_OWNER_REQUIRED',
    });
    expect(await store.expirePendingOlderThan(Date.now() + 1_000)).toBe(0);
    expect((await store.get('ask'))?.status).toBe('pending');
    expect(submit).not.toHaveBeenCalled();
  });

  it('never expires a stale Desktop request while attempting a legacy dismissal', async () => {
    await store.upsert({ ...pending('sync'), createdAt: 1 });
    await expect(client().dismiss(target)).rejects.toMatchObject({
      code: 'QUESTIONNAIRE_OWNER_REQUIRED',
    });
    expect((await store.get('ask'))?.status).toBe('pending');
  });

  it('retains a Desktop wait when the legacy runtime begins a new questionnaire', async () => {
    await store.upsert(pending('sync'));
    const next = pending();
    next.requestId = next.request.id = 'next';
    const result = await store.beginPendingWithPolicy({
      record: next,
      policy: 'replaceable',
      createdAtCutoff: 0,
    });
    expect(result).toEqual({ status: 'created', supersededRequestIds: [] });
    expect((await store.get('ask'))?.status).toBe('pending');
    expect((await store.get('next'))?.status).toBe('pending');
  });

  it('does not treat a v2 question as a legacy Goal gate', async () => {
    await store.upsert(pending('async'));
    expect(await store.hasUnresolvedBySession('worker')).toBe(false);
    expect(await store.findLatestBySession('worker')).toBeNull();
    expect((await client().getPending(owner))?.requestId).toBe('ask');
  });

  it('keeps an ordinary ask visible beside a newer plugin preparation card', async () => {
    await store.upsert(pending('sync'));
    const card = pending();
    card.requestId = card.request.id = 'plugin';
    card.request.mode = 'plugin-preparation';
    await store.upsert(card);
    expect((await client().getPending(owner))?.requestId).toBe('ask');
    expect((await store.get('plugin'))?.status).toBe('pending');
    expect(submit).not.toHaveBeenCalled();
  });

  it('only lists owners of current, open questions, without requesting any body', async () => {
    const now = Date.now();
    await store.upsert(pending('sync'));
    await store.upsert({
      ...pending(),
      sessionId: 'closed',
      requestId: 'closed',
      status: 'answered',
    });
    await store.upsert({
      ...pending(),
      sessionId: 'skipped',
      requestId: 'skipped',
      dismissedAt: now,
    });
    await store.upsert({
      ...pending(),
      sessionId: 'old',
      requestId: 'old',
      createdAt: now - 100_000,
    });
    expect(await store.listPendingSessionIds(now - 50_000)).toEqual(['worker']);
  });

  it('omits skipped v2 rows whose stored status is still pending', async () => {
    await store.upsert({ ...pending('sync'), dismissedAt: Date.now() });
    expect(await client().getPending(owner)).toBeNull();
  });
});
