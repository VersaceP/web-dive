'use strict';

// 用户念出来的号码。模型写号码时容易漏掉一两位，拿识别出来的原话对一下。

const DIGITS = { 〇: 0, 零: 0, 幺: 1, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const DIGIT = `[0-9${Object.keys(DIGITS).join('')}]`;
const GAP = new RegExp(`(?<=${DIGIT})[\\s,，、-]+(?=${DIGIT})`, 'g');
const RUN = new RegExp(`${DIGIT}{6,}`, 'g');
const LONG_RUN = new RegExp(`${DIGIT}{7,}`, 'g');

// 一句话里的长号码，统一成数字：“幺三八，零零一一” → “1380011”。
function numbersIn(text) {
  return (String(text || '').replace(GAP, '').match(RUN) || []).map((run) => [...run].map((char) => DIGITS[char] ?? char).join(''));
}

function isSubsequence(short, long) {
  let at = 0;
  for (const char of long) if (char === short[at]) at += 1;
  return at === short.length;
}

// 要填的号码比用户念的少一两位，其余都对得上：返回用户念的那一个。said 按先后排列，最近的在最后。
function fullNumber(typed, said) {
  const number = String(typed ?? '').replace(/[\s-]/g, '');
  if (!/^\d{6,}$/.test(number)) return null;
  for (const text of [...said].reverse()) {
    for (const spoken of numbersIn(text).reverse()) {
      if (spoken === number) return null;
      const missing = spoken.length - number.length;
      if (missing > 0 && missing <= 2 && isSubsequence(number, spoken)) return spoken;
    }
  }
  return null;
}

// 2027-01-31 这样的日期不是号码。
const DATE = /((?<![\d-])20\d{2}-(?:0?[1-9]|1[0-2])-(?:0?[1-9]|[12]\d|3[01])(?!\d|-\d))/;

// 写日志用：手机号、卡号只记位数。
function maskNumbers(text) {
  const hide = (part) => part.replace(GAP, '').replace(LONG_RUN, (run) => `<${run.length} 位数字>`);
  return String(text).split(DATE).map((part, i) => (i % 2 ? part : hide(part))).join('');
}

const SECRET = /密码|口令|password/i;
const CODE = new RegExp(`(?:大写|小写|[A-Za-z0-9${Object.keys(DIGITS).join('')}@#$%&*_.!-]){3,}`, 'g');

// 写日志用：除了号码，念出来的密码也不能留下。before 是前面说过的话：“密码是”和密码本身常常分两句说。
function maskSpoken(text, before = '') {
  const plain = String(text);
  const at = plain.search(SECRET);
  if (at < 0) return maskNumbers(SECRET.test(before) ? plain.replace(CODE, (run) => `<${run.length} 个字>`) : plain);
  const [word] = SECRET.exec(plain);
  const rest = plain.slice(at + word.length);
  const hidden = rest.replace(GAP, '').search(CODE) >= 0 || /大写|小写/.test(rest) ? `<${[...rest].length} 个字>` : rest;
  return maskNumbers(`${plain.slice(0, at).replace(CODE, (run) => `<${run.length} 个字>`)}${word}${hidden}`);
}

// 用户自己要按 Esc 键。“不要用 Escape”不算。
function wantsEscape(said) {
  const key = /esc(?:ape)?(?![a-z])|退出键/i;
  return key.test(said) && !new RegExp(`(?:不要|不用|不能|不许|别|不|甭)[^，。,.]{0,8}(?:${key.source})`, 'i').test(said);
}

module.exports = { wantsEscape, fullNumber, maskNumbers, maskSpoken, numbersIn };
