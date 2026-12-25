'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { WebCrossSocket } = require('./webcross-socket');

const PROTOCOL_VERSION = '2026-07-28';
const ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
  'io.modelcontextprotocol/clientCapabilities': {},
};
const IDENTITY_ERROR = /identity|agent|expired|register|unauthor/i;

class WebCrossError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'WebCrossError';
    this.code = code;
    Object.assign(this, extra);
  }
}

// WebCross 运行时写下的描述文件，里面有它这次用的地址。每次现读：它重启换了端口也能跟上。
function runtimeHost() {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.webcross', 'runtime', 'dispatcher-host.json'), 'utf8')) || {};
  } catch {
    return {};
  }
}

const DEFAULT_PORT = 61168;
const isSocket = (url) => /^wss?:/i.test(url || '');
const portUrl = (port) => `ws://127.0.0.1:${port}/ws`;
// WebSocket 和 HTTP 用的是同一个端口（用户电脑上都是 62689），文件里只写了 HTTP 的地址。
function samePort(url) {
  try {
    return portUrl(Number(new URL(url).port) || DEFAULT_PORT);
  } catch {
    return null;
  }
}
// 没有手动填端口时用哪个地址。WEBCROSS_MCP_ENDPOINT 是给测试指定地址用的。
const autoUrl = () =>
  process.env.WEBCROSS_MCP_ENDPOINT ||
  process.env.WEBCROSS_WS_URL ||
  Object.values(runtimeHost()).find((value) => typeof value === 'string' && isSocket(value)) ||
  samePort(runtimeHost().mcpEndpoint) ||
  portUrl(DEFAULT_PORT);
const httpUrl = () => {
  const given = process.env.WEBCROSS_MCP_ENDPOINT;
  return given && !isSocket(given) ? given : runtimeHost().mcpEndpoint || null;
};

function lastSseData(text) {
  const datas = text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim());
  return datas.at(-1);
}

// 错误代码（例如 target-occluded）和说明一起原样给模型。
function failed(content) {
  const message = content.observation || content.message || 'WebCross 操作失败';
  const code = content.code && content.code !== 'unknown' && !message.includes(content.code) ? `${content.code}: ` : '';
  return new WebCrossError(content.code || 'action-failed', code + message, {
    details: content.details ?? content.data,
    suggestion: String(content.suggested_prompt || '').slice(0, 300),
  });
}

function toData(result) {
  const content = result?.structuredContent ?? {};
  if (result?.isError || (content.code && !content.data)) throw failed(content);
  return content.data ?? content;
}

// Boson 规定：工具满 10 秒没有结果，服务端就让模型先开口，它会一边等一边乱说、重复调用。所以要在这之前给出结果。
const CALL_MS = 8000;
// 这几样本来就慢，多等一会儿。
const SLOW_CALL = /^(?:fleet_create|download_|file_|dom_get_img|page_screenshot)/;

// 本机的连接，通就是一瞬间的事。
const CONNECT_MS = 2000;

// 优先用 WebSocket 长连接，页面有动静时 WebCross 会主动通知（'event'）；连不上才用原来的 HTTP（MCP）。
class WebCrossClient extends EventEmitter {
  // port()：用户在设置里填的 WebSocket 端口，没填就是空。每次连接时现读，改了不用重启。
  constructor({ endpoint, timeoutMs = 30000, port = () => null } = {}) {
    super();
    // 指定了地址就只用它，不会改用别的。
    this.fixedEndpoint = endpoint || null;
    this.port = port;
    this.usedEndpoint = null;
    this.timeoutMs = timeoutMs;
    this.agentId = null;
    this.fleets = [];
    this.seq = 0;
    this.socket = null;
    this.overHttp = false;
  }

  get endpoint() {
    return this.fixedEndpoint || this.socket?.url || process.env.WEBCROSS_MCP_ENDPOINT || httpUrl();
  }

  // 要连的地址：设置里填的端口优先。
  address(port = this.port()) {
    return this.fixedEndpoint || (port ? portUrl(port) : autoUrl());
  }

  // 现在的连接情况，给设置界面看。
  get link() {
    if (!this.agentId) return null;
    return { via: this.via, port: this.socket ? new URL(this.socket.url).port : '' };
  }

  // 端口改了：断开，下一个操作用新地址重新连。
  reset() {
    const { socket } = this;
    this.socket = null;
    this.agentId = null;
    this.overHttp = false;
    if (!socket) return;
    socket.dropped = true;
    socket.close();
  }

  get via() {
    return this.socket ? 'WebSocket' : 'HTTP';
  }

  // watch：每个动作和它的结果都交给运行记录一份。
  async call(tool, args = {}) {
    const done = this.watch?.(tool, args);
    try {
      const data = await this.run(tool, args);
      done?.({ data });
      return data;
    } catch (err) {
      done?.({ err });
      throw err;
    }
  }

  async run(tool, args) {
    const limit = SLOW_CALL.test(tool) ? this.timeoutMs : Math.min(this.timeoutMs, CALL_MS);
    // 连接、注册、操作合起来不超过这么久。
    const until = Date.now() + limit;
    try {
      await this.ready(until);
      try {
        return await this.send(tool, args, until);
      } catch (err) {
        if (!(err instanceof WebCrossError) || !IDENTITY_ERROR.test(`${err.code} ${err.message}`)) throw err;
        this.agentId = null;
        await this.ready(until);
        return await this.send(tool, args, until);
      }
    } catch (err) {
      if (err.code !== 'no-answer') throw err;
      console.log(`[WebCross] ${tool} ${limit}ms 没有回应`);
      throw new WebCrossError('no-answer', `WebCross ${limit / 1000} 秒没有回应`);
    }
  }

  // 几个调用同时到，只连接、注册一次。
  async ready(until) {
    if (this.agentId) return;
    this.joining ||= this.join(until).finally(() => {
      this.joining = null;
    });
    await this.joining;
  }

  async join(until) {
    if (!this.socket && !this.overHttp) await this.connect();
    const { socket } = this;
    try {
      const data = await this.send('system_register', {}, until);
      if (!data?.registered || !data.agentId) throw new WebCrossError('register-failed', 'WebCross 注册失败');
      // WebSocket 规定注册之后先取一次动作清单，否则下一个操作会被断开。
      if (socket) await this.send('system_get_capabilities', { guide: 'omit' }, until);
      if (socket?.dropped) throw new WebCrossError('network', 'WebCross 断开了连接');
      this.fleets = data.fleets || [];
      this.agentId = data.agentId;
    } catch (err) {
      // 用户刚改了端口：这条连接已经不要了。
      if (socket?.dropped) throw err;
      this.socket = null;
      socket?.close();
      // 能连上却不让注册（例如要求登录）：这条路走不通，改用 HTTP。
      if (socket && err.code !== 'no-answer' && !this.fixedEndpoint && httpUrl()) {
        console.log(`[WebCross] WebSocket 注册不成功：${err.message}。改用 HTTP`);
        this.overHttp = true;
        await this.join(until);
        return;
      }
      // 下次从头再连，先试 WebSocket。
      this.overHttp = false;
      throw err;
    }
  }

  async connect() {
    const url = this.address();
    if (!isSocket(url)) {
      this.overHttp = true;
      return;
    }
    const socket = new WebCrossSocket(url);
    try {
      await socket.open(CONNECT_MS);
    } catch (err) {
      socket.close();
      if (this.fixedEndpoint || !httpUrl()) throw new WebCrossError('network', `无法连接 WebCross（${url}）：${err.message || err.code}，请确认 WebCross 已经启动`);
      console.log(`[WebCross] WebSocket 连不上（${url}）：${err.message || err.code}。改用 HTTP`);
      this.overHttp = true;
      return;
    }
    if (!this.fixedEndpoint) console.log(`[WebCross] 已用 WebSocket 连接：${url}`);
    this.socket = socket;
    socket.on('event', (name, payload) => this.emit('event', name, payload));
    socket.on('close', () => {
      if (this.socket !== socket) return;
      console.log('[WebCross] WebSocket 断开了，下次操作时重新连接');
      this.socket = null;
      this.agentId = null;
    });
  }

  async send(tool, args, until) {
    const left = until - Date.now();
    if (left <= 0) throw new WebCrossError('no-answer', 'WebCross 没有回应');
    if (this.overHttp) {
      return toData(await this.rpc('tools/call', { name: tool, arguments: this.agentId ? { ...args, agentId: this.agentId } : args }, tool, left));
    }
    if (!this.socket) this.agentId = null;
    const answer = this.socket ? await this.socket.request(tool, args, left) : { closed: true };
    if (answer.late) throw new WebCrossError('no-answer', 'WebCross 没有回应');
    if (answer.closed) throw new WebCrossError('network', 'WebCross 断开了连接');
    if (answer.failure) throw failed(answer.failure);
    return answer.data;
  }

  async rpc(method, params, toolName, wait) {
    const endpoint = this.fixedEndpoint || httpUrl();
    if (!endpoint) {
      throw new WebCrossError('no-endpoint', '找不到 WebCross 的 MCP 端点，请先启动 WebCross');
    }
    if (this.usedEndpoint && this.usedEndpoint !== endpoint && method === 'tools/call' && toolName !== 'system_register') {
      // WebCross 换了端口，原来的身份已经失效，先重新注册。
      this.usedEndpoint = endpoint;
      this.agentId = null;
      throw new WebCrossError('agent-expired', 'WebCross 已重启，需要重新注册');
    }
    this.usedEndpoint = endpoint;
    const headers = {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': PROTOCOL_VERSION,
      'Mcp-Method': method,
    };
    if (toolName) headers['Mcp-Name'] = toolName;
    const body = {
      jsonrpc: '2.0',
      id: ++this.seq,
      method,
      params: { ...(params || {}), _meta: ENVELOPE },
    };

    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(wait),
      });
    } catch (err) {
      if (err.name === 'TimeoutError') throw new WebCrossError('no-answer', 'WebCross 没有回应');
      throw new WebCrossError('network', `无法连接 WebCross（${endpoint}）：${err.message}，请确认 WebCross 已经启动`);
    }
    const text = await response.text();
    let message;
    try {
      message = (response.headers.get('content-type') || '').includes('event-stream')
        ? JSON.parse(lastSseData(text))
        : JSON.parse(text);
    } catch {
      throw new WebCrossError('protocol', `WebCross 返回了无法解析的内容（HTTP ${response.status}）`);
    }
    if (!response.ok || message.error) {
      throw new WebCrossError(message.error?.code || `http-${response.status}`, message.error?.message || 'WebCross 请求失败');
    }
    return message.result;
  }
}

module.exports = { WebCrossClient, WebCrossError };
