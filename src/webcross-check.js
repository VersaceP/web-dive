'use strict';

// “检测连接”：另开一条 WebSocket，走一遍连接、注册、查窗口列表，全部成功才算通。不影响正在用的连接。

const { WebCrossClient } = require('./webcross');

const CHECK_MS = 5000;

function reason(err, port) {
  const text = `${err.code || ''} ${err.message || ''}`;
  const status = /server response: (\d+)/.exec(text)?.[1];
  if (/ECONNREFUSED/.test(text)) return `端口 ${port} 连不上：没有程序在用这个端口。请确认 WebCross 已经启动，端口没有填错`;
  if (status === '401' || status === '403') return `端口 ${port} 是通的，但 WebCross 要求登录令牌（环境变量 ABCP_JWT_TOKEN）`;
  if (status || /Parse Error|Invalid .*header|hang up|ECONNRESET/i.test(text)) return `端口 ${port} 有程序在用，但不是 WebCross 的 WebSocket 端口`;
  if (/no-answer|timed out/i.test(text)) return `端口 ${port} 没有回应。可能不是 WebCross 的端口，也可能是 WebCross 卡住了`;
  return `端口 ${port} 能连上，但不能操作：${err.message}`;
}

async function checkWebCross(client, typed) {
  const url = client.address(typed || null);
  const port = new URL(url).port || '80';
  const probe = new WebCrossClient({ endpoint: url, timeoutMs: CHECK_MS });
  const started = Date.now();
  let result;
  try {
    await probe.call('fleet_list', {});
    const later = typed && url !== client.address() ? '。点“保存设置”后改用这个端口' : '';
    result = { ok: true, message: `连接成功：端口 ${port}，用时 ${Date.now() - started} 毫秒${later}` };
  } catch (err) {
    result = { ok: false, message: reason(err, port) };
  } finally {
    probe.reset();
  }
  console.log(`[WebCross] 检测连接：${result.message}`);
  return result;
}

module.exports = { checkWebCross };
