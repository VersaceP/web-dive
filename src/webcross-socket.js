'use strict';

// 和 WebCross 之间的一条 WebSocket 长连接：请求按编号对应回答，页面有动静时 WebCross 会主动通知。

const { EventEmitter } = require('node:events');
const WebSocket = require('ws');

// 太久没有来往，有的服务端会断开，所以隔一会儿打个招呼。
const PING_MS = 20000;

const DOMAINS = { dom: 'DOM' };
const upper = (word) => word.charAt(0).toUpperCase() + word.slice(1);

// 同一个动作在两种接法里名字不同：dom_get_ax_tree → DOM.getAXTree。
function actionOf(tool) {
  const [domain, first, ...rest] = tool.split('_');
  return `${DOMAINS[domain] || upper(domain)}.${first}${rest.map(upper).join('')}`.replace('AxTree', 'AXTree');
}

class WebCrossSocket extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.seq = 0;
    this.waiting = new Map();
  }

  open(timeoutMs) {
    const token = process.env.ABCP_JWT_TOKEN;
    const ws = new WebSocket(this.url, {
      handshakeTimeout: timeoutMs,
      perMessageDeflate: false,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    this.ws = ws;
    ws.on('message', (data) => this.receive(data));
    return new Promise((resolve, reject) => {
      ws.once('open', () => {
        this.pinging = setInterval(() => ws.ping(), PING_MS);
        this.pinging.unref?.();
        resolve();
      });
      ws.on('error', (err) => reject(err));
      ws.once('close', () => {
        clearInterval(this.pinging);
        reject(new Error('连接被关闭'));
        for (const { gone } of this.waiting.values()) gone();
        this.waiting.clear();
        this.emit('close');
      });
    });
  }

  // 返回 { data } 或 { failure }；到时间没有回答返回 { late: true }，中途断开返回 { closed: true }。
  request(tool, params, timeoutMs) {
    const id = `w${(this.seq += 1)}`;
    return new Promise((resolve) => {
      const finish = (result) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ late: true }), Math.max(0, timeoutMs));
      this.waiting.set(id, { answer: (message) => finish(this.read(message)), gone: () => finish({ closed: true }) });
      if (this.ws.readyState !== WebSocket.OPEN) return finish({ closed: true });
      return this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method: actionOf(tool), params }), (err) => err && finish({ closed: true }));
    });
  }

  read({ result, error }) {
    if (error) {
      const detail = error.data && typeof error.data === 'object' ? error.data : {};
      return { failure: { ...detail, code: String(detail.code ?? error.code ?? ''), message: detail.message || error.message } };
    }
    if (result?.code && !('data' in result)) return { failure: result };
    return { data: result?.data ?? result ?? {} };
  }

  receive(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message?.method === 'System.notification') {
      const { event, payload } = message.params?.data || {};
      if (event) this.emit('event', event, payload || {});
      return;
    }
    this.waiting.get(message?.id)?.answer(message);
  }

  close() {
    this.ws?.terminate();
  }
}

module.exports = { WebCrossSocket, actionOf };
