'use strict';

// 对话日志：每天一个文件，放在 exe 旁边的“Web dive 对话记录”里。
// 只记用户说的话、模型完整的回复（包括被打断的）、每一步操作和连接问题，不掺语音服务的事件。
// 密码和长号码只记字数，和运行日志一样。

const fs = require('node:fs');
const path = require('node:path');

const two = (n) => String(n).padStart(2, '0');
let queue = Promise.resolve();

function saveTalk(text, at = new Date()) {
  const dir = process.env.WEB_DIVE_TALK_LOG;
  if (!dir) return queue;
  const file = path.join(dir, `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}.txt`);
  const time = `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
  // 回复里的换行并成一行，每行都有时间；用户每说一句就空一行，好分段。
  const line = `${/^用户/.test(text) ? '\n' : ''}${time} ${String(text).replace(/\s*\n\s*/g, ' ').trim()}\n`;
  // 一条接一条写，顺序不会乱；写不了也不影响使用。
  queue = queue
    .then(() => fs.promises.mkdir(dir, { recursive: true }))
    .then(() => fs.promises.appendFile(file, line))
    .catch(() => {});
  return queue;
}

module.exports = { saveTalk };
