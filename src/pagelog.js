'use strict';

// 把最近几次读到的页面存下来，放在日志旁边：上半部分是给模型看的，下半部分是 WebCross 原样返回的。
// 操作错了的时候，一看就知道是哪一边的问题：WebCross 没返回、我们漏给了，还是模型看到了却选错。

const fs = require('node:fs');
const path = require('node:path');

const KEEP = 12;
// 输入框里填的内容只记字数，和日志一样。
const hideValues = (text) => text.replace(/\b(value=)"((?:[^"\\]|\\.)*)"/g, (_, name, value) => `${name}"<${[...value].length} 个字>"`);

async function write(dir, { url, title, shown, part, parts, raw }) {
  await fs.promises.mkdir(dir, { recursive: true });
  const at = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const stamp = `${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}-${String(at.getMilliseconds()).padStart(3, '0')}`;
  const body = [`${title}\n${url}\n`, `===== 给模型看的（第 ${part} 部分，共 ${parts} 部分）=====\n${shown}\n`, `===== WebCross 返回的 =====\n${raw}\n`].join('\n');
  await fs.promises.writeFile(path.join(dir, `${stamp}.txt`), hideValues(body));
  const old = (await fs.promises.readdir(dir)).filter((name) => /^\d{4}-\d{6}-\d{3}\.txt$/.test(name)).sort().slice(0, -KEEP);
  await Promise.all(old.map((name) => fs.promises.unlink(path.join(dir, name)).catch(() => {})));
}

// 不等它写完，也不让它影响操作。
function savePage(page) {
  const dir = process.env.WEB_DIVE_PAGE_LOG;
  if (dir) write(dir, page).catch(() => {});
}

module.exports = { savePage, hideValues };
