'use strict';

const https = require('node:https');
const WebSocket = require('ws');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { loadRoutes, saveRoute } = require('./settings');

const ATTEMPT_TIMEOUT_MS = Number(process.env.ATTEMPT_TIMEOUT_MS) || 9000;
// 服务端主动关闭时使用的代码。出现这些代码说明已经连上服务端，换线路也没有用。
const SERVER_CLOSE_CODES = new Set([1007, 1008, 1011, 1012, 3000, 4429]);
const preferredRoutes = new Map(
  Object.entries(loadRoutes()).filter(([, route]) => route === 'direct' || route === 'proxy'),
);

function proxyUrl() {
  return (
    process.env.GEMINI_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    ''
  );
}

// 写进日志的代理地址，不带用户名和密码。
function proxyName() {
  try {
    return new URL(proxyUrl()).host;
  } catch {
    return '';
  }
}

// 连接路线：每个服务各自记住上次成功的路线，再按直连、代理的顺序尝试。
function connectionRoutes(host) {
  const proxy = proxyUrl();
  const mode = (process.env.GEMINI_PROXY_MODE || 'auto').toLowerCase();
  const preferred = preferredRoutes.get(host);
  let routes;
  if (mode === 'proxy') routes = proxy ? ['proxy'] : [];
  else if (mode === 'direct') routes = ['direct'];
  else routes = proxy ? ['direct', 'proxy'] : ['direct'];
  if (preferred && routes.includes(preferred)) {
    routes = [preferred, ...routes.filter((route) => route !== preferred)];
  }
  return routes;
}

function openRoute(url, route, headers, onOpen, onMessage) {
  return new Promise((resolve, reject) => {
    const options = { headers, handshakeTimeout: ATTEMPT_TIMEOUT_MS + 1000 };
    if (route === 'proxy') options.agent = new HttpsProxyAgent(proxyUrl());
    const ws = new WebSocket(url, options);
    let settled = false;
    let opened = false;
    let timer;
    const waitFor = (stage) => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(Object.assign(new Error(`${stage}（等了 ${ATTEMPT_TIMEOUT_MS / 1000} 秒）`), { routeOk: opened })), ATTEMPT_TIMEOUT_MS);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {
        // 连接已经断开
      }
      reject(err);
    };

    ws.on('error', (err) => fail(err));
    ws.on('close', (code, reason) => {
      if (settled) return;
      const text = String(reason || '').slice(0, 1200);
      const err = new Error(`服务端关闭了连接（代码 ${code}）：${text || (code === 1006 ? '网络不通，连接被中断' : '请检查网络或密钥')}`);
      err.reason = text;
      err.closeCode = code;
      err.fatal = SERVER_CLOSE_CODES.has(code);
      // 握手成功后才被关闭，说明这条线路能到达服务端（例如因密钥无效被拒），值得记住。
      err.routeOk = opened;
      fail(err);
    });
    // 会话就绪时调用：既可以由 onMessage 返回 true 触发，也可以由会话自己在稍后调用。
    const ready = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ws);
    };
    ws.on('open', () => {
      opened = true;
      // 握手和会话就绪分开计时，日志里才看得出卡在哪一步。
      waitFor('已经连上，但会话一直没有就绪');
      onOpen(ws, ready);
    });
    // Google 用二进制帧发 JSON，所以不能只认文字帧。
    ws.on('message', (data) => {
      if (settled) return;
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (onMessage(ws, message, ready)) ready();
    });
    const { host } = new URL(url);
    waitFor(route === 'proxy' ? `代理 ${proxyName()} 没有连到 ${host}` : `没有连到 ${host}`);
  });
}

// 建立连接：onOpen 在握手成功后发送配置，onMessage 收到“就绪”消息时返回 true。
async function connectSocket(url, { headers = {}, label = '服务', onOpen, onMessage, describe }) {
  const failures = [];
  const host = new URL(url).host;
  const remember = (route) => {
    if (preferredRoutes.get(host) === route) return;
    preferredRoutes.set(host, route);
    try {
      saveRoute(host, route);
    } catch {
      // 记不住线路只影响下次启动的速度，不影响本次连接
    }
  };
  let last = null;
  for (const route of connectionRoutes(host)) {
    try {
      const ws = await openRoute(url, route, headers, onOpen, onMessage);
      remember(route);
      return { ws, route };
    } catch (err) {
      last = err;
      const text = describe ? describe(err) : err.message;
      failures.push(`${route === 'proxy' ? '走代理' : '直连'}：${text}`);
      if (err.routeOk) remember(route);
      if (err.fatal) break;
    }
  }
  const err = new Error(`无法连接${label}。${failures.join('；') || '没有可用的线路'}`);
  // 保留最后一次失败的关闭代码，调用方据此判断要不要自动重试。
  err.closeCode = last?.closeCode;
  err.fatal = Boolean(last?.fatal);
  // 每条线路都没有连到服务端，和密钥、模型都没有关系。
  err.unreachable = !last?.closeCode && !last?.routeOk;
  throw err;
}

function requestRoute(url, route, headers) {
  return new Promise((resolve, reject) => {
    const options = { method: 'GET', headers, timeout: ATTEMPT_TIMEOUT_MS };
    if (route === 'proxy') options.agent = new HttpsProxyAgent(proxyUrl());
    const request = https.request(url, options, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try {
          body = JSON.parse(text);
        } catch {
          // 不是 JSON 时只返回状态码
        }
        resolve({ status: response.statusCode, body });
      });
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error(`${ATTEMPT_TIMEOUT_MS / 1000} 秒内没有收到服务端回应`)));
    request.on('error', reject);
    request.end();
  });
}

// 普通 HTTPS 请求，线路选择与 WebSocket 相同：收到任何 HTTP 响应都说明这条线路能到达服务端。
async function requestJson(url, { headers = {} } = {}) {
  const failures = [];
  const host = new URL(url).host;
  for (const route of connectionRoutes(host)) {
    try {
      const result = await requestRoute(url, route, headers);
      return { ...result, route };
    } catch (err) {
      failures.push(`${route === 'proxy' ? '走代理' : '直连'}：${err.message}`);
    }
  }
  const err = new Error(`连不上 ${host}。${failures.join('；') || '没有可用的线路'}`);
  err.network = true;
  throw err;
}

module.exports = { connectSocket, requestJson, proxyUrl };
