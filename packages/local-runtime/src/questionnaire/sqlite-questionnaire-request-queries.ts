import { type DataDirInput, type DatabaseLike, withLocalRuntimeDb } from '../persistence/db.js';
import {
  isOwnedActionRequest,
  legacyQuestionnairePredicate,
  QUALIFIED_QUESTIONNAIRE_ROW_SELECT,
  QUESTIONNAIRE_ROW_SELECT,
  type QuestionnaireRequestRow,
  toCompatibleQuestionnaireRequestRecord,
} from './sqlite-row-codec.js';
import type { QuestionnaireRequestRecord } from './store.js';

export class SqliteQuestionnaireRequestQueries {
  constructor(private readonly dataDir: DataDirInput) {}

  async get(requestId: string): Promise<QuestionnaireRequestRecord | null> {
    return this.withDb((db) => {
      const row = db
        .prepare(
          `SELECT ${QUESTIONNAIRE_ROW_SELECT} FROM questionnaire_requests WHERE request_id = ?`,
        )
        .get(requestId) as QuestionnaireRequestRow | undefined;
      return row ? toCompatibleQuestionnaireRequestRecord(row) : null;
    });
  }

  async getAll(): Promise<QuestionnaireRequestRecord[]> {
    return this.withDb((db) =>
      (
        db
          .prepare(
            `
            SELECT ${QUALIFIED_QUESTIONNAIRE_ROW_SELECT}
            FROM questionnaire_requests qr
            INNER JOIN local_runtime_sessions s ON s.session_id = qr.session_id
            ORDER BY qr.created_at ASC, qr.rowid ASC
          `,
          )
          .all() as QuestionnaireRequestRow[]
      ).map(toCompatibleQuestionnaireRequestRecord),
    );
  }

  async listPendingSessionIds(createdAtCutoff: number): Promise<readonly string[]> {
    return this.withDb((db) => {
      const rows = db
        .prepare(
          `
        SELECT DISTINCT session_id FROM questionnaire_requests
        WHERE status = 'pending' AND dismissed_at IS NULL AND created_at >= ?
      `,
        )
        .all(createdAtCutoff) as { session_id: string }[];
      return rows.map((row) => row.session_id);
    });
  }

  async findAllPendingForRecovery(): Promise<QuestionnaireRequestRecord[]> {
    return this.withDb((db) =>
      (
        db
          .prepare(
            `
            SELECT ${QUALIFIED_QUESTIONNAIRE_ROW_SELECT}
            FROM questionnaire_requests qr
            INNER JOIN local_runtime_sessions s ON s.session_id = qr.session_id
            WHERE qr.status = 'pending'
            ORDER BY qr.created_at DESC, qr.rowid DESC
          `,
          )
          .all() as QuestionnaireRequestRow[]
      ).map(toCompatibleQuestionnaireRequestRecord),
    );
  }

  async findAnsweredPendingInject(): Promise<QuestionnaireRequestRecord[]> {
    return this.withDb((db) =>
      (
        db
          .prepare(
            `
            SELECT ${QUALIFIED_QUESTIONNAIRE_ROW_SELECT}
            FROM questionnaire_requests qr
            INNER JOIN local_runtime_sessions s ON s.session_id = qr.session_id
            WHERE qr.status = 'answered'
              AND qr.answered_at IS NOT NULL
              AND qr.injected_at IS NULL
              AND json_valid(qr.request_json) = 1
            ORDER BY qr.answered_at ASC, qr.rowid ASC
          `,
          )
          .all() as QuestionnaireRequestRow[]
      )
        .map(toCompatibleQuestionnaireRequestRecord)
        .filter((record) => !isOwnedActionRequest(record.request)),
    );
  }

  async findOwnedActionsPendingCompletion(): Promise<QuestionnaireRequestRecord[]> {
    return this.withDb((db) =>
      (
        db
          .prepare(
            `
            SELECT ${QUALIFIED_QUESTIONNAIRE_ROW_SELECT}
            FROM questionnaire_requests qr
            INNER JOIN local_runtime_sessions s ON s.session_id = qr.session_id
            WHERE qr.status IN ('answered', 'dismissed')
              AND qr.injected_at IS NULL
              AND json_valid(qr.request_json) = 1
            ORDER BY COALESCE(qr.answered_at, qr.dismissed_at, qr.created_at) ASC
          `,
          )
          .all() as QuestionnaireRequestRow[]
      )
        .map(toCompatibleQuestionnaireRequestRecord)
        .filter((record) => isOwnedActionRequest(record.request)),
    );
  }

  async findLatestPendingBySession(
    sessionId: string,
    createdAtCutoff = Number.MIN_SAFE_INTEGER,
    options?: { readonly legacyOnly?: boolean },
  ): Promise<QuestionnaireRequestRecord | null> {
    return this.withDb((db) => {
      const row = db
        .prepare(
          `
          SELECT ${QUESTIONNAIRE_ROW_SELECT}
          FROM questionnaire_requests
          WHERE session_id = ?
            AND status = 'pending'
            AND dismissed_at IS NULL
            AND created_at >= ?
            AND CASE WHEN json_valid(request_json)
              THEN json_extract(request_json, '$.mode') IS NOT 'plugin-preparation'
              ELSE 1 END
            ${options?.legacyOnly ? 'AND ' + legacyQuestionnairePredicate(db) : ''}
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1
        `,
        )
        .get(sessionId, createdAtCutoff) as QuestionnaireRequestRow | undefined;
      return row ? toCompatibleQuestionnaireRequestRecord(row) : null;
    });
  }

  async findLatestBySession(sessionId: string): Promise<QuestionnaireRequestRecord | null> {
    return this.withDb((db) => {
      const row = db
        .prepare(
          `
          SELECT ${QUESTIONNAIRE_ROW_SELECT}
          FROM questionnaire_requests
          WHERE session_id = ?
            AND ${legacyQuestionnairePredicate(db)}
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1
        `,
        )
        .get(sessionId) as QuestionnaireRequestRow | undefined;
      return row ? toCompatibleQuestionnaireRequestRecord(row) : null;
    });
  }

  async findLatestPlanReviewBySession(
    sessionId: string,
    createdAtCutoff = Number.MIN_SAFE_INTEGER,
  ): Promise<QuestionnaireRequestRecord | null> {
    return this.withDb((db) => {
      const row = db
        .prepare(
          `
          SELECT ${QUESTIONNAIRE_ROW_SELECT}
          FROM questionnaire_requests qr
          WHERE qr.session_id = ?
            AND (qr.status != 'pending' OR qr.created_at >= ?)
            AND CASE
              WHEN json_valid(qr.request_json) = 1 THEN
                json_extract(qr.request_json, '$.mode') = 'plan'
                  AND json_type(qr.request_json, '$.modePayload.planReview.markdown') = 'text'
                  AND json_type(qr.request_json, '$.modePayload.planReview.path') = 'text'
              ELSE 0
            END
          ORDER BY qr.created_at DESC, qr.request_id DESC
          LIMIT 1
        `,
        )
        .get(sessionId, createdAtCutoff) as QuestionnaireRequestRow | undefined;
      return row ? toCompatibleQuestionnaireRequestRecord(row) : null;
    });
  }

  async hasUnresolvedBySession(sessionId: string): Promise<boolean> {
    return this.withDb((db) =>
      Boolean(
        db
          .prepare(
            `
            SELECT 1 AS present
            FROM questionnaire_requests
            WHERE session_id = ?
              AND ${legacyQuestionnairePredicate(db)}
              AND (
                status = 'pending'
                OR (status = 'answered' AND injected_at IS NULL)
              )
            LIMIT 1
          `,
          )
          .get(sessionId),
      ),
    );
  }

  private withDb<T>(fn: (db: DatabaseLike) => T): T {
    return withLocalRuntimeDb(this.dataDir, fn);
  }
}
