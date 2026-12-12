// 作答狀態機（規格 §5）：伺服器決定題目、輪數、遷移題與評分。
// 學生端只送：作答文字、session_id、request_id。
//
// 每次作答：
//   1. 短交易：驗證 session 歸屬與狀態、冪等檢查、預留 request（每個 session 同時只有一筆 pending）、配額
//   2. 交易外：呼叫模型（逾時中止）
//   3. 短交易：確認 request 仍為 pending，寫入有效回合、api_calls、更新狀態，存下回應以供重取
//
// 狀態：explain（解釋＋最多 3 次追問）→ transfer（遷移題）→ done（已評分）
import { redact } from './redact.js';
import { tutorPrompt, gradePrompt, parseJsonReply, MAXR, PROMPT_VERSION, RUBRIC_VERSION } from './prompts.js';
import { publicConcept, questionText, rubricLabels } from './content.js';
import { tx, uuid, iso, sha256 } from './util.js';
import { opsLog } from './log.js';

export const MAX_ANSWER_CHARS = 1500;
const REQ_ID = /^[A-Za-z0-9-]{8,64}$/;

export class HttpError extends Error {
  constructor(status, code, extra = {}) { super(code); this.status = status; this.code = code; this.extra = extra; }
}

export class TutorEngine {
  constructor({ db, content, model, cfg, offered }) {
    this.db = db; this.content = content; this.model = model; this.cfg = cfg;
    this.offered = offered || [{ concept: 'p', mode: 'pre' }];
  }

  // 伺服器重啟後的復原：本服務是單一實例，啟動時殘留的 pending 都是中斷的請求，標成 expired 讓學生可重送。
  recoverOnStartup() {
    const r = this.db.prepare("UPDATE requests SET status = 'expired', error = 'restart', completed_at = ? WHERE status = 'pending'").run(Date.now());
    if (r.changes) opsLog({ evt: 'recover', count: Number(r.changes) });
    return Number(r.changes);
  }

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
        feedback_type_assigned, feedback_type_used, prompt_version, model, state, rounds, started_at)
        VALUES (?,?,NULL,?,?,?,'socratic','socratic',?,?,'explain',0,?)`)
        .run(id, studentId, conceptId, this.content.version, mode, PROMPT_VERSION, this.model.name, iso());
      this.addTurn(id, 'question', questionText(this.content.C[conceptId], mode), null);
      return id;
    });
  }

  latestSession(studentId) {
    const r = this.db.prepare('SELECT session_id FROM sessions WHERE student_id = ? ORDER BY started_at DESC LIMIT 1').get(studentId);
    return r ? r.session_id : null;
  }

  addTurn(sessionId, role, text, requestId) {
    const { n } = this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM turns WHERE session_id = ?').get(sessionId);
    this.db.prepare('INSERT INTO turns(session_id, seq, role, text, request_id, created_at) VALUES (?,?,?,?,?,?)')
      .run(sessionId, n, role, text, requestId, iso());
  }

  getOwnedSession(sessionId, studentId) {
    const s = this.db.prepare('SELECT * FROM sessions WHERE session_id = ? AND student_id = ?').get(String(sessionId), studentId);
    if (!s) throw new HttpError(404, 'not_found');
    return s;
  }

  // 學生端可見的狀態：題目、自己的作答、助教回覆、遷移題、分數與評語。
  // 不含：標準答案、核心要素、迷思代碼、評分理由以外的評分欄位、模型與提示版本。
  view(sessionId, studentId) {
    const s = this.getOwnedSession(sessionId, studentId);
    const turns = this.db.prepare('SELECT seq, role, text FROM turns WHERE session_id = ? ORDER BY seq').all(s.session_id);
    const g = s.state === 'done'
      ? this.db.prepare('SELECT score, label, justification FROM grades WHERE session_id = ? ORDER BY created_at DESC LIMIT 1').get(s.session_id)
      : null;
    const pending = this.db.prepare("SELECT request_id FROM requests WHERE session_id = ? AND status = 'pending' AND expires_at > ?").get(s.session_id, Date.now());
    return {
      session_id: s.session_id,
      concept: publicConcept(this.content, s.concept_id, s.mode),
      state: s.state,
      rounds: s.rounds,
      max_rounds: MAXR,
      messages: turns.map(t => ({ seq: t.seq, role: t.role, text: t.text })),
      pending_request_id: pending ? pending.request_id : null,
      grade: g ? { score: g.score, label: g.label, justification: g.justification } : null,
      rubric: rubricLabels(this.content),
    };
  }

  // 回傳 { status, body }
  async submit(studentId, sessionId, requestId, text) {
    if (typeof requestId !== 'string' || !REQ_ID.test(requestId)) throw new HttpError(400, 'bad_request_id');
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'empty_answer');
    if (text.length > MAX_ANSWER_CHARS) throw new HttpError(400, 'too_long', { max: MAX_ANSWER_CHARS });
    const red = redact(text.trim());
    const inputHash = sha256(red);
    const nowMs = Date.now();
    const holdMs = this.cfg.modelTimeoutMs + this.cfg.pendingGraceMs;

    // ── 1. 短交易：預留 ──
    const reserved = tx(this.db, () => {
      const s = this.getOwnedSession(sessionId, studentId);
      const ex = this.db.prepare('SELECT * FROM requests WHERE request_id = ?').get(requestId);
      if (ex) {
        if (ex.session_id !== s.session_id || ex.student_id !== studentId) throw new HttpError(409, 'request_id_conflict');
        if (ex.input_hash !== inputHash) throw new HttpError(409, 'request_id_reused');
        if (ex.status === 'done') return { replay: JSON.parse(ex.response_json) };
        if (ex.status === 'pending' && ex.expires_at > nowMs) return { pending: true };
      }
      if (!['explain', 'transfer'].includes(s.state)) throw new HttpError(409, 'session_closed');
      // 過期的 pending 釋放（逾時或中斷）
      this.db.prepare("UPDATE requests SET status = 'expired', error = 'timeout', completed_at = ? WHERE session_id = ? AND status = 'pending' AND expires_at <= ?")
        .run(nowMs, s.session_id, nowMs);
      const live = this.db.prepare("SELECT request_id FROM requests WHERE session_id = ? AND status = 'pending'").get(s.session_id);
      if (live) throw new HttpError(409, 'busy', { pending_request_id: live.request_id });
      const dayStart = new Date(new Date(nowMs).toISOString().slice(0, 10)).getTime();
      const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM requests WHERE student_id = ? AND created_at >= ?').get(studentId, dayStart);
      if (n >= this.cfg.dailyLimitPerStudent) throw new HttpError(429, 'rate_limited');
      if (ex) {
        // 同一 request_id 先前失敗或過期：允許以同一 id 重試
        this.db.prepare("UPDATE requests SET status = 'pending', error = NULL, created_at = ?, expires_at = ?, completed_at = NULL WHERE request_id = ?")
          .run(nowMs, nowMs + holdMs, requestId);
      } else {
        this.db.prepare(`INSERT INTO requests(request_id, session_id, student_id, input_hash, status, created_at, expires_at)
          VALUES (?,?,?,?,'pending',?,?)`).run(requestId, s.session_id, studentId, inputHash, nowMs, nowMs + holdMs);
      }
      const turns = this.db.prepare("SELECT role, text FROM turns WHERE session_id = ? ORDER BY seq").all(s.session_id);
      return { session: s, turns };
    });
    if (reserved.replay) return { status: 200, body: { ...reserved.replay, replayed: true } };
    if (reserved.pending) return { status: 202, body: { request_id: requestId, status: 'pending' } };

    // ── 2. 交易外：呼叫模型 ──
    const s = reserved.session;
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
      parsed = parseJsonReply(result.text);
      if (kind === 'tutor' && (typeof parsed.reply !== 'string' || !parsed.reply.trim())) throw new Error('bad_reply');
      if (kind === 'grade' && !Number.isFinite(parseInt(parsed.score, 10))) throw new Error('bad_grade');
    } catch (e) {
      err = ac.signal.aborted ? 'timeout' : (result ? 'parse' : 'upstream');
    } finally { clearTimeout(timer); }
    const ms = Date.now() - t0;

    // ── 3. 短交易：寫入 ──
    return tx(this.db, () => {
      const usage = result?.usage || {};
      const callStatus = err || 'ok';
      const req = this.db.prepare('SELECT status FROM requests WHERE request_id = ?').get(requestId);
      const superseded = !req || req.status !== 'pending';
      this.db.prepare(`INSERT INTO api_calls(call_id, session_id, request_id, kind, model, input_tokens, cache_write_tokens,
        cache_read_tokens, output_tokens, cost, status, ms, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(uuid(), s.session_id, requestId, kind, result?.model || this.model.name, usage.input_tokens ?? null,
          usage.cache_write_tokens ?? null, usage.cache_read_tokens ?? null, usage.output_tokens ?? null,
          this.cost(usage), superseded && !err ? 'discarded' : callStatus, ms, iso());
      opsLog({ evt: 'model', kind, model: result?.model || this.model.name, ms, status: superseded && !err ? 'discarded' : callStatus,
        input_tokens: usage.input_tokens, output_tokens: usage.output_tokens });
      if (superseded) return { status: 409, body: { error: 'superseded', request_id: requestId } };
      if (err) {
        this.db.prepare("UPDATE requests SET status = 'failed', error = ?, completed_at = ? WHERE request_id = ?").run(err, Date.now(), requestId);
        return { status: err === 'timeout' ? 504 : 502, body: { error: err, retry: true, request_id: requestId } };
      }
      this.addTurn(s.session_id, 'student', red, requestId);
      if (kind === 'tutor') {
        const rounds = s.rounds + 1;
        this.addTurn(s.session_id, 'tutor', String(parsed.reply).slice(0, 2000), requestId);
        const toTransfer = parsed.done === true || rounds >= MAXR;
        if (toTransfer) this.addTurn(s.session_id, 'transfer', this.content.C[s.concept_id].transfer, requestId);
        this.db.prepare('UPDATE sessions SET rounds = ?, state = ? WHERE session_id = ?')
          .run(rounds, toTransfer ? 'transfer' : 'explain', s.session_id);
      } else {
        const score = Math.max(0, Math.min(3, parseInt(parsed.score, 10)));
        const arr = v => JSON.stringify(Array.isArray(v) ? v.map(String).slice(0, 20) : []);
        this.db.prepare(`INSERT INTO grades(grade_id, session_id, grader, score, label, justification, misconceptions,
          key_points_met, rubric_version, prompt_version, model, batch_job_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,?)`)
          .run(uuid(), s.session_id, 'live_model', score, this.content.RUBRIC[score].l, String(parsed.justification || '').slice(0, 1000),
            arr(parsed.misconceptions), arr(parsed.key_points_met), RUBRIC_VERSION, PROMPT_VERSION, result.model, iso());
        this.db.prepare("UPDATE sessions SET state = 'done', ended_at = ? WHERE session_id = ?").run(iso(), s.session_id);
      }
      const body = { request_id: requestId, session: this.view(s.session_id, studentId) };
      body.session.pending_request_id = null;
      this.db.prepare("UPDATE requests SET status = 'done', response_json = ?, completed_at = ? WHERE request_id = ?")
        .run(JSON.stringify(body), Date.now(), requestId);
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
