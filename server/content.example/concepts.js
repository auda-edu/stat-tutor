// 範例教材（只含 p 值一個概念）。正式教材放在 CONTENT_DIR 指向的目錄，不進 git。
// 格式與根目錄 concepts.js 相同，另加 CONTENT_VERSION。
export const CONTENT_VERSION = 'example-2026-12-12';

export const RUBRIC = [
  { s: 0, l: '迷思', d: '解釋中有明確迷思，追問後仍未修正。' },
  { s: 1, l: '部分正確', d: '抓到部分要素，但不完整、混有迷思，或需追問才修正。' },
  { s: 2, l: '正確', d: '完整且正確說明核心概念，沒有迷思。' },
  { s: 3, l: '能遷移', d: '概念正確，且能在遷移題的新情境中正確應用。' }];

export const MODES = { pre: '預習', hw: '作業' };

export const C = {
  p: {
    name: 'p 值的意義',
    answer: 'p 值是在「虛無假設為真」的前提下，單純因抽樣變異而得到和觀察結果一樣極端或更極端資料的機率。p = 0.03 表示：如果兩組在母體中真的沒有差異，大約只有 3% 的機會會看到這麼大或更大的差異。它衡量的是資料與虛無假設的相容程度，不是假設本身為真的機率，也不代表效果大小或臨床重要性。',
    keys: ['以虛無假設為真為前提（條件機率）', '「一樣極端或更極端」的資料', '來源是抽樣變異', '不等於效果大小或重要性'],
    mis: [
      ['M1', 'p 值是虛無假設為真的機率（例：有 3% 機率兩組沒差）'],
      ['M2', '1 − p 是研究假設為真或結果正確的機率'],
      ['M3', 'p 越小代表效果越大、越有臨床意義'],
      ['M4', 'p > 0.05 代表證明兩組沒有差異'],
      ['M5', 'p 值是「結果純屬偶然」或「犯錯」的機率'],
      ['M6', '0.05 是本質分界，0.049 與 0.051 意義截然不同']],
    pre: '某研究比較兩種飲食對膽固醇的影響，報告 p = 0.03。請用你自己的話說明：這個 p 值是什麼意思？',
    hw: '下面是比較控制組與服藥組收縮壓（sbp, mmHg）的 R 輸出。請用自己的話解釋 p-value = 0.03084 對這個研究問題代表什麼，並說明它「不能」告訴我們什麼。',
    r: `> t.test(sbp ~ group, data = trial)

	Welch Two Sample t-test

data:  sbp by group
t = 2.214, df = 57.3, p-value = 0.03084
alternative hypothesis: true difference in means between group control and group treatment is not equal to 0
95 percent confidence interval:
  0.6305 12.5295
sample estimates:
  mean in group control mean in group treatment
                 138.42                  131.84 `,
    transfer: '遷移題：一項 n = 5000 的大型試驗發現，新藥讓收縮壓平均只降低 0.8 mmHg，但 p < 0.001。研究者說「藥效極為顯著，應該全面推廣」。你會怎麼回應？請說明理由。',
  },
};
