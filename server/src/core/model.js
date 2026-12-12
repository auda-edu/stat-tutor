// 模型呼叫介面：complete({ kind, system, user, signal }) → { text, usage, model }
// 送出的內容只有：教材與規則（system）、題目與已遮蔽的作答（user）。不送姓名、學號、研究代碼、IP，也不帶 metadata。
export class AnthropicModel {
  constructor({ apiKey, model, fetchImpl = fetch, maxTokens = 800 }) {
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY 未設定');
    this.apiKey = apiKey; this.model = model; this.fetch = fetchImpl; this.maxTokens = maxTokens;
    this.name = model;
  }
  buildBody({ system, user }) {
    return { model: this.model, max_tokens: this.maxTokens, system, messages: [{ role: 'user', content: user }] };
  }
  async complete(req) {
    const r = await this.fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify(this.buildBody(req)),
      signal: req.signal,
    });
    if (!r.ok) { const e = new Error('upstream'); e.status = r.status; throw e; }
    const data = await r.json();
    const u = data.usage || {};
    return {
      text: (data.content || []).filter(b => b.type === 'text').map(b => b.text).join(''),
      model: data.model || this.model,
      usage: {
        input_tokens: u.input_tokens ?? 0,
        output_tokens: u.output_tokens ?? 0,
        cache_write_tokens: u.cache_creation_input_tokens ?? 0,
        cache_read_tokens: u.cache_read_input_tokens ?? 0,
      },
    };
  }
}

// 假模型：不打真 API。依作答文字給出可預期的回應，供測試與本機端到端。
// - 追問：學生答案同時提到「虛無假設」與「極端」→ done=true；否則追問。
// - 評分：遷移題答案提到「效果」或「臨床」→ 3 分；解釋完整 → 2 分；否則 1 分。
// 可設定 delayMs、failTimes（前 N 次丟錯）、hang（永不回應，用來測逾時）、
// gated（每次呼叫都等測試手動放行，用來做確定性的並行測試）、output（覆寫回傳的 JSON，用來測 schema 驗證）。
export class FakeModel {
  constructor(opts = {}) {
    this.name = 'fake-model';
    this.delayMs = opts.delayMs || 0;
    this.failTimes = opts.failTimes || 0;
    this.hang = !!opts.hang;
    this.gated = !!opts.gated;
    this.output = opts.output || null;
    this.calls = [];
    this.waiting = [];
  }
  // 放行第 i 個等待中的呼叫（gated 模式）
  release(i = 0) { const w = this.waiting.splice(i, 1)[0]; if (!w) throw new Error('no waiting call'); w(); }
  async waitForCalls(n) { while (this.waiting.length < n) await new Promise(r => setTimeout(r, 1)); }
  async complete(req) {
    this.calls.push({ kind: req.kind, system: req.system, user: req.user });
    if (this.hang) {
      await new Promise((_, rej) => req.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
    }
    if (this.gated) await new Promise(res => this.waiting.push(res));
    if (this.delayMs) await new Promise(r => setTimeout(r, this.delayMs));
    if (this.failTimes > 0) { this.failTimes--; throw new Error('fake upstream failure'); }
    const studentLines = req.user.split('\n').filter(l => l.startsWith('學生：'));
    const last = studentLines.at(-1) || '';
    const all = studentLines.join('\n');
    let out;
    if (req.kind === 'tutor') {
      const done = /虛無假設/.test(last) && /極端/.test(last);
      out = done
        ? { reply: '（假模型）你提到了前提與「更極端」的資料，說得很清楚。', misconceptions: [], understanding: '正確', done: true }
        : { reply: '（假模型）你說的機率，是在什麼前提下算出來的？如果兩組真的沒有差異，會發生什麼事？', misconceptions: ['M1'], understanding: '部分正確', done: false };
    } else {
      const lastTransfer = last;
      const explained = /虛無假設/.test(all) && /極端/.test(all);
      const transferOk = /效果|臨床/.test(lastTransfer);
      const score = explained && transferOk ? 3 : explained ? 2 : 1;
      out = { score, label: ['迷思', '部分正確', '正確', '能遷移'][score],
        justification: '（假模型評語）依你的解釋與遷移題作答給分。下一步：試著區分統計顯著與實際效果大小。',
        misconceptions: score < 2 ? ['M1'] : [], key_points_met: explained ? ['以虛無假設為真為前提（條件機率）'] : [] };
    }
    if (this.output && this.output[req.kind] !== undefined) out = this.output[req.kind];
    const text = typeof out === 'string' ? out : JSON.stringify(out);
    return { text, model: this.name, usage: { input_tokens: Math.ceil((req.system.length + req.user.length) / 2), output_tokens: Math.ceil(text.length / 2), cache_write_tokens: 0, cache_read_tokens: 0 } };
  }
}

export function createModel(cfg) {
  if (cfg.modelProvider === 'anthropic') return new AnthropicModel({ apiKey: cfg.anthropicApiKey, model: cfg.model });
  if (cfg.modelProvider === 'fake') return new FakeModel();
  throw new Error(`未知的 MODEL_PROVIDER：${cfg.modelProvider}`);
}
