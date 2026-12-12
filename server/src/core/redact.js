// 外送與入庫前的遮蔽。第 1 階段處理：9 位數學號樣式、email。
// 規格 §7 另要求處理註解、檔名、路徑中的姓名等，留待第 2 階段（R 程式作業）擴充。
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
// 9 位數（前後不接其他數字）；允許中間不夾分隔符的連續數字。全形數字先正規化。
const STUDENT_NO = /(?<![0-9])[0-9]{9}(?![0-9])/g;

const toHalfWidthDigits = s => s.replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));

export function redact(text) {
  let s = toHalfWidthDigits(String(text ?? ''));
  s = s.replace(EMAIL, '[email]');
  s = s.replace(STUDENT_NO, '[學號]');
  return s;
}
