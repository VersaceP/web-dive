'use strict';

// 遮掉日志和运行记录里的号码和密码。

const DIGITS = { 〇: 0, 零: 0, 幺: 1, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const DIGIT = `[0-9${Object.keys(DIGITS).join('')}]`;
const GAP = new RegExp(`(?<=${DIGIT})[\\s,，、-]+(?=${DIGIT})`, 'g');
const LONG_RUN = new RegExp(`${DIGIT}{7,}`, 'g');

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

module.exports = { maskNumbers, maskSpoken };
