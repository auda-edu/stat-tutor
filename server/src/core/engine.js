// 作答狀態機（規格 §5）：伺服器決定題目、輪數、遷移題與評分。
// 學生端只送：作答文字、request_id、目前的輪次版本 turn_version（session_id 在路徑上）。
//
// 每次作答：
//   1. 短交易：驗證歸屬與狀態 → 已完成的 request_id 先重播 → 核對輪次版本 → 只允許一筆 pending
//      → 配額（按 attempt 計）→ 產生伺服器端 attempt（有效期限、預期輪次版本）
//   2. 交易外：呼叫模型（逾時中止）
//   3. 短交易：核對 attempt 仍是該 request 的目前 attempt、未過期、session 版本未變；
//      全部成立才寫入有效回合並把版本 +1。不成立的結果一律丟棄（api_calls 照記，status = discarded）。
//
// 單實例：原型只允許一個 student-api 實例。startup() 在同一交易內取得租約並做啟動清理；
// 之後每次預留與提交的交易都核對租約仍屬於本實例（instanceId），被接手的舊實例無法寫入。
//
// 狀態：explain（解釋＋最多 3 次追問）→ transfer（遷移題）→ done（已評分）
import { redact } from './redact.js';
import { tutorPrompt, gradePrompt, parseJsonReply, validateTutorReply, validateGrade, MAXR, PROMPT_VERSION, RUBRIC_VERSION } from './prompts.js';
import { publicConcept, questionText, rubricLabels } from './content.js';
import { tx, uuid, iso, sha256 } from './util.js';
import { opsLog } from './log.js';
import { acquireLease, ownsLease } from './lease.js';

export const LEASE_NAME = 'student-api';

export const MAX_ANSWER_CHARS = 1500;
const REQ_ID = /^[A-Za-z0-9-]{8,64}$/;

export class HttpError extends Error {
  constructor(status, code, extra = {}) { super(code); this.status = status; this.code = code; this.extra = extra; }
}

export class TutorEngine {
  constructor({ db, content, model, cfg, offered, instanceId = null }) {
    this.db = db; this.content = content; this.model = model; this.cfg = cfg;
    this.instanceId = instanceId;   // 有值時，交易內核對租約
    this.offered = offered || [{ concept: 'p', mode: 'pre' }];
  }

  // 啟動：同一交易內取得租約並清理殘留 pending（都屬於已停止的舊實例，標成 expired 讓學生可重送）
  startup({ leaseMs = 30000, instanceId, now } = {}) {
    let recovered = 0;
    this.instanceId = acquireLease(this.db, LEASE_NAME, { leaseMs, instanceId, now, onAcquired: () => { recovered = this.recoverPending(); } });
    if (recovered) opsLog({ evt: 'recover', count: recovered });
    return { instanceId: this.instanceId, recovered };
  }

  recoverPending() {
    const now = Date.now();
    this.db.prepare("UPDATE attempts SET status = 'expired', error = 'restart', finished_at = ? WHERE status = 'pending'").run(now);
    return Number(this.db.prepare("UPDATE requests SET status = 'expired', error = 'restart', completed_at = ? WHERE status = 'pending'").run(now).changes);
  }

  // 測試用：不取租約，直接清理（等同舊版 recoverOnStartup）
  recoverOnStartup() { return tx(this.db, () => this.recoverPending()); }

  leaseOk() { return !this.instanceId || ownsLease(this.db, LEASE_NAME, this.instanceId); }

  offeredList() {
    return this.offered.filter(o => this.content.C[o.concept] && this.content.MODES[o.mode])
      .map(o => ({ concept: o.concept, name: this.content.C[o.concept].name, mode: o.mode, mode_name: this.content.MODES[o.mode] }));
  }

  startSession(studentId, conceptId, mode) {
    if (!this.offered.some(o => o.concept === conceptId && o.mode === mode) || !this.content.C[conceptId]) {
      throw new HttpError(400, 'not_offered');
    }
    return tx(this.db, () => {
      const open = this.db.prepare(`SELECT session_id FROM sessions WHERE student_id = ? AND concept_id = ? AND mode = ?
        AND state IN ('explain','transfer') ORDER BY started_at DESC LIMIT 1`).get(studentId, conceptId, mode);
      if (open) return open.session_id;
      const id = uuid();
      this.db.prepare(`INSERT INTO sessions(session_id, student_id, block_id, concept_id, content_version, mode,
        feedback_type_assigned, feedback_type_used, prompt_version, model, state, rounds, turn_version, started_at)
        VALUES (?,?,NULL,?,?,?,'socratic','socratic',?,?,'explain',0,0,?)`)
        .run(id, studentId, conceptId, this.content.version, mode, PROMPT_VERSION, this.model.name, iso());
      this.addTurn(id, 'question', questionText(this.content.C[conceptId], mode), null, null, 0);
      return id;
    });
  }

  latestSession(studentId) {
    const r = this.db.prepare('SELECT session_id FROM sessions WHERE student_id = ? ORDER BY started_at DESC LIMIT 1').get(studentId);
    return r ? r.session_id : null;
  }

  addTurn(sessionId, role, text, requestId, attemptId, version) {
    const { n } = this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM turns WHERE session_id = ?').get(sessionId);
    this.db.prepare('INSERT INTO turns(session_id, seq, role, text, request_id, attempt_id, turn_version, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(sessionId, n, role, text, requestId, attemptId, version, iso());
  }

  getOwnedSession(sessionId, studentId) {
    const s = this.db.prepare('SELECT * FROM sessions WHERE session_id = ? AND student_id = ?').get(String(sessionId), studentId);
    if (!s) throw new HttpError(404, 'not_found');
    return s;
  }

  // 學生端可見的狀態（白名單）：題目、自己的作答、助教回覆、遷移題、分數／等級／評語、輪次版本。
  view(sessionId, studentId) {
    const s = this.getOwnedSession(sessionId, studentId);
    const turns = this.db.prepare('SELECT seq, role, text FROM turns WHERE session_id = ? ORDER BY seq').all(s.session_id);
    const g = s.state === 'done'
      ? this.db.prepare('SELECT score, label, justification FROM grades WHERE session_id = ? ORDER BY created_at DESC LIMIT 1').get(s.session_id)
      : null;
    const pending = this.db.prepare(`SELECT r.request_id FROM requests r JOIN attempts a ON a.attempt_id = r.current_attempt_id
      WHERE r.session_id = ? AND r.status = 'pending' AND a.expires_at > ?`).get(s.session_id, Date.now());
    return {
      session_id: s.session_id,
      concept: publicConcept(this.content, s.concept_id, s.mode),
      state: s.state,
      rounds: s.rounds,
      max_rounds: MAXR,
      turn_version: s.turn_version,
      messages: turns.map(t => ({ seq: t.seq, role: t.role, text: t.text })),
      pending_request_id: pending ? pending.request_id : null,
      grade: g ? { score: g.score, label: g.label, justification: g.justification } : null,
      rubric: rubricLabels(this.content),
    };
  }

  // 釋放 session 中已過期的 pending（attempt 逾時、程序卡住）
  expireStale(sessionId, nowMs) {
    const stale = this.db.prepare(`SELECT r.request_id, a.attempt_id FROM requests r JOIN attempts a ON a.attempt_id = r.current_attempt_id
      WHERE r.session_id = ? AND r.status = 'pending' AND a.expires_at <= ?`).all(sessionId, nowMs);
    for (const x of stale) {
      this.db.prepare("UPDATE attempts SET status = 'expired', error = 'timeout', finished_at = ? WHERE attempt_id = ? AND status = 'pending'").run(nowMs, x.attempt_id);
      this.db.prepare("UPDATE requests SET status = 'expired', error = 'timeout', completed_at = ? WHERE request_id = ?").run(nowMs, x.request_id);
    }
  }

  // 回傳 { status, body }
  async submit(studentId, sessionId, { request_id: requestId, text, turn_version: turnVersion } = {}) {
    if (typeof requestId !== 'string' || !REQ_ID.test(requestId)) throw new HttpError(400, 'bad_request_id');
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'empty_answer');
    if (text.length > MAX_ANSWER_CHARS) throw new HttpError(400, 'too_long', { max: MAX_ANSWER_CHARS });
    if (!Number.isInteger(turnVersion) || turnVersion < 0) throw new HttpError(400, 'bad_turn_version');
    const red = redact(text.trim());
    const inputHash = sha256(red);
    const nowMs = Date.now();
    const holdMs = this.cfg.modelTimeoutMs + this.cfg.pendingGraceMs;

    // ── 1. 短交易：預留 ──
    const reserved = tx(this.db, () => {
      if (!this.leaseOk()) throw new HttpError(503, 'lease_lost');
      const s = this.getOwnedSession(sessionId, studentId);
      const ex = this.db.prepare('SELECT * FROM requests WHERE request_id = ?').get(requestId);
      if (ex) {
        if (ex.session_id !== s.session_id || ex.student_id !== studentId) throw new HttpError(409, 'request_id_conflict');
        if (ex.input_hash !== inputHash) throw new HttpError(409, 'request_id_reused');
        // 已完成：先重播，不看版本
        if (ex.status === 'done') return { replay: JSON.parse(ex.response_json) };
        if (ex.status === 'pending') {
          const a = this.db.prepare('SELECT expires_at FROM attempts WHERE attempt_id = ?').get(ex.current_attempt_id);
          if (a && a.expires_at > nowMs) return { pending: true };
        }
        if (ex.expected_version !== turnVersion) throw new HttpError(409, 'version_conflict', { turn_version: s.turn_version });
      }
      if (s.turn_version !== turnVersion) throw new HttpError(409, 'version_conflict', { turn_version: s.turn_version });
      if (!['explain', 'transfer'].includes(s.state)) throw new HttpError(409, 'session_closed');
      this.expireStale(s.session_id, nowMs);
      const live = this.db.prepare("SELECT request_id FROM requests WHERE session_id = ? AND status = 'pending'").get(s.session_id);
      if (live) throw new HttpError(409, 'busy', { pending_request_id: live.request_id });
      const dayStart = new Date(new Date(nowMs).toISOString().slice(0, 10)).getTime();
      const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE student_id = ? AND created_at >= ?').get(studentId, dayStart);
      if (n >= this.cfg.dailyLimitPerStudent) throw new HttpError(429, 'rate_limited');
      const attemptId = uuid();
      if (ex) {
        this.db.prepare("UPDATE requests SET status = 'pending', error = NULL, current_attempt_id = ?, completed_at = NULL WHERE request_id = ?")
          .run(attemptId, requestId);
      } else {
        this.db.prepare(`INSERT INTO requests(request_id, session_id, student_id, input_hash, expected_version, status, current_attempt_id, created_at)
          VALUES (?,?,?,?,?,'pending',?,?)`).run(requestId, s.session_id, studentId, inputHash, s.turn_version, attemptId, nowMs);
      }
      this.db.prepare(`INSERT INTO attempts(attempt_id, request_id, session_id, student_id, expected_version, status, created_at, expires_at)
        VALUES (?,?,?,?,?,'pending',?,?)`).run(attemptId, requestId, s.session_id, studentId, s.turn_version, nowMs, nowMs + holdMs);
      const turns = this.db.prepare('SELECT role, text FROM turns WHERE session_id = ? ORDER BY seq').all(s.session_id);
      return { session: s, turns, attemptId };
    });
    if (reserved.replay) return { status: 200, body: { ...reserved.replay, replayed: true } };
    if (reserved.pending) return { status: 202, body: { request_id: requestId, status: 'pending' } };

    // ── 2. 交易外：呼叫模型 ──
    const { session: s, attemptId } = reserved;
    const turns = [...reserved.turns.map(t => ({ role: t.role === 'question' ? 'tutor' : t.role, text: t.text })), { role: 'student', text: red }];
    const kind = s.state === 'explain' ? 'tutor' : 'grade';
    const prompt = kind === 'tutor'
      ? tutorPrompt(this.content, s.concept_id, s.mode, turns, s.rounds)
      : gradePrompt(this.content, s.concept_id, s.mode, turns);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.cfg.modelTimeoutMs);
    const t0 = Date.now();
    let result = null, parsed = null, err = null;
    try {
      result = await this.model.complete({ ...prompt, signal: ac.signal });
      const raw = parseJsonReply(result.text);
      parsed = kind === 'tutor' ? validateTutorReply(raw) : validateGrade(raw, this.content.RUBRIC);
    } catch (e) {
      err = ac.signal.aborted ? 'timeout' : (result ? 'invalid_output' : 'upstream');
    } finally { clearTimeout(timer); }
    const ms = Date.now() - t0;

    // ── 3. 短交易：核對 attempt 後寫入 ──
    return tx(this.db, () => {
      const now = Date.now();
      const att = this.db.prepare('SELECT * FROM attempts WHERE attempt_id = ?').get(attemptId);
      const req = this.db.prepare('SELECT status, current_attempt_id FROM requests WHERE request_id = ?').get(requestId);
      const cur = this.db.prepare('SELECT turn_version, rounds, state FROM sessions WHERE session_id = ?').get(s.session_id);
      let verdict = 'ok';
      if (!this.leaseOk()) verdict = 'lease_lost';
      else if (!att || att.status !== 'pending' || !req || req.status !== 'pending' || req.current_attempt_id !== attemptId) verdict = 'superseded';
      else if (now > att.expires_at) verdict = 'attempt_expired';
      else if (cur.turn_version !== att.expected_version) verdict = 'version_conflict';

      const usage = result?.usage;
      const known = !!usage;   // 逾時、連線失敗：用量未知，記 NULL 不記 0
      this.db.prepare(`INSERT INTO api_calls(call_id, session_id, request_id, attempt_id, kind, model, usage_known, input_tokens, cache_write_tokens,
        cache_read_tokens, output_tokens, cost, status, ms, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(uuid(), s.session_id, requestId, attemptId, kind, result?.model || this.model.name, known ? 1 : 0,
          known ? usage.input_tokens ?? null : null, known ? usage.cache_write_tokens ?? null : null,
          known ? usage.cache_read_tokens ?? null : null, known ? usage.output_tokens ?? null : null,
          known ? this.cost(usage) : null, verdict === 'ok' ? (err || 'ok') : 'discarded', ms, iso());
      opsLog({ evt: 'model', kind, model: result?.model || this.model.name, ms, status: verdict === 'ok' ? (err || 'ok') : 'discarded',
        input_tokens: known ? usage.input_tokens : null, output_tokens: known ? usage.output_tokens : null });

      if (verdict === 'lease_lost') return { status: 503, body: { error: 'lease_lost', retry: true, request_id: requestId } };
      if (verdict === 'superseded') {
        if (att && att.status === 'pending') this.db.prepare("UPDATE attempts SET status = 'discarded', error = 'superseded', finished_at = ? WHERE attempt_id = ?").run(now, attemptId);
        return { status: 409, body: { error: 'superseded', request_id: requestId } };
      }
      if (verdict === 'attempt_expired') {
        this.db.prepare("UPDATE attempts SET status = 'expired', error = 'late', finished_at = ? WHERE attempt_id = ?").run(now, attemptId);
        this.db.prepare("UPDATE requests SET status = 'expired', error = 'late', completed_at = ? WHERE request_id = ?").run(now, requestId);
        return { status: 409, body: { error: 'attempt_expired', retry: true, request_id: requestId } };
      }
      if (verdict === 'version_conflict') {
        this.db.prepare("UPDATE attempts SET status = 'discarded', error = 'version_conflict', finished_at = ? WHERE attempt_id = ?").run(now, attemptId);
        this.db.prepare("UPDATE requests SET status = 'failed', error = 'version_conflict', completed_at = ? WHERE request_id = ?").run(now, requestId);
        return { status: 409, body: { error: 'version_conflict', turn_version: cur.turn_version } };
      }
      if (err) {
        this.db.prepare("UPDATE attempts SET status = 'failed', error = ?, finished_at = ? WHERE attempt_id = ?").run(err, now, attemptId);
        this.db.prepare("UPDATE requests SET status = 'failed', error = ?, completed_at = ? WHERE request_id = ?").run(err, now, requestId);
        return { status: err === 'timeout' ? 504 : 502, body: { error: err, retry: true, request_id: requestId } };
      }

      const v = att.expected_version;
      this.addTurn(s.session_id, 'student', red, requestId, attemptId, v);
      if (kind === 'tutor') {
        const rounds = cur.rounds + 1;
        this.addTurn(s.session_id, 'tutor', parsed.reply.slice(0, 2000), requestId, attemptId, v);
        const toTransfer = parsed.done || rounds >= MAXR;
        if (toTransfer) this.addTurn(s.session_id, 'transfer', this.content.C[s.concept_id].transfer, requestId, attemptId, v);
        this.db.prepare('UPDATE sessions SET rounds = ?, state = ?, turn_version = turn_version + 1 WHERE session_id = ?')
          .run(rounds, toTransfer ? 'transfer' : 'explain', s.session_id);
      } else {
        this.db.prepare(`INSERT INTO grades(grade_id, session_id, grader, score, label, justification, misconceptions,
          key_points_met, rubric_version, prompt_version, model, batch_job_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,?)`)
          .run(uuid(), s.session_id, 'live_model', parsed.score, parsed.label, parsed.justification.slice(0, 1000),
            JSON.stringify(parsed.misconceptions), JSON.stringify(parsed.key_points_met), RUBRIC_VERSION, PROMPT_VERSION, result.model, iso());
        this.db.prepare("UPDATE sessions SET state = 'done', ended_at = ?, turn_version = turn_version + 1 WHERE session_id = ?").run(iso(), s.session_id);
      }
      this.db.prepare("UPDATE attempts SET status = 'done', finished_at = ? WHERE attempt_id = ?").run(now, attemptId);
      this.db.prepare("UPDATE requests SET status = 'done', completed_at = ? WHERE request_id = ?").run(now, requestId);
      const body = { request_id: requestId, session: this.view(s.session_id, studentId) };
      this.db.prepare('UPDATE requests SET response_json = ? WHERE request_id = ?').run(JSON.stringify(body), requestId);
      return { status: 200, body };
    });
  }

  cost(u) {
    const p = this.cfg.price || {};
    const c = ((u.input_tokens || 0) * (p.input || 0) + (u.output_tokens || 0) * (p.output || 0)
      + (u.cache_write_tokens || 0) * (p.cacheWrite || 0) + (u.cache_read_tokens || 0) * (p.cacheRead || 0)) / 1e6;
    return Number.isFinite(c) ? c : null;
  }
}
