'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { WebSocketServer } = require('ws');

const { WebCrossClient } = require('./webcross');
const { checkWebCross } = require('./webcross-check');
const { Browser } = require('./browser');
const { ClientSession } = require('./session');
const settings = require('./settings');
const { checkBoson, checkGemini } = require('./keycheck');
const { createTools } = require('./tools');
const { RunLog } = require('./runlog');
const { version } = require('../package.json');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};
const KEY_STATE_TEXT = {
  saved: '密钥已在设置中保存',
  env: '密钥已从系统环境变量读取',
  none: '密钥未配置，请点击界面上的“设置”填写',
};

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^(["'])(.*)\1$/, '$2');
    }
  }
}

function sendJson(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}'));
      } catch {
        reject(new Error('请求内容不是有效的 JSON'));
      }
    });
    request.on('error', reject);
  });
}

function serveStatic(request, response) {
  const urlPath = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath === '/' ? 'index.html' : urlPath));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('页面不存在');
    return;
  }
  response.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(response);
}

async function checkKey(body) {
  const config = settings.resolve();
  const provider = body.provider === 'gemini' ? 'gemini' : 'higgs';
  // 输入框里有新填的密钥就检测它（不保存），否则检测当前在用的密钥。
  const typed = typeof body.key === 'string' ? body.key : '';
  if (provider === 'gemini') return checkGemini(typed || config.geminiApiKey);
  return checkBoson(typed || config.bosonApiKey);
}

// 启动本机服务。网页版直接运行本文件；桌面版（Electron）调用 start() 并传入端口和监听地址。
function start({ port = Number(process.env.PORT) || 8787, host } = {}) {
  loadDotEnv(path.join(ROOT, '.env'));

  const client = new WebCrossClient({ timeoutMs: 20000, port: () => settings.resolve().webcrossPort });
  const tools = createTools(new Browser({ client }));
  const runs = new RunLog({
    isSecret: tools.isSecret,
    about: () => {
      const config = settings.resolve();
      return { app: `Web dive ${version}`, model: settings.PROVIDERS[config.provider].label, thinking: settings.thinkingOf(config) };
    },
  });
  client.watch = (tool, args) => runs.action(tool, args);
  client.on('event', (name, payload) => runs.event(name, payload));
  // 直接关掉程序时，把还没写的写完。
  process.once('exit', () => runs.save({ last: true }));
  const clients = new Set();

  // 保存设置后，所有已连接的界面都切换到新的语音模型。
  const updateSettings = (patch) => {
    const before = settings.resolve().webcrossPort;
    const saved = settings.save(patch);
    for (const session of clients) session.applySettings();
    if (saved.webcrossPort !== before) relink(saved.webcrossPort);
    return settings.publicView(saved);
  };

  // 端口改了，马上用新端口连一次，把结果告诉用户。
  const relink = async (port) => {
    client.reset();
    let ok = false;
    let message;
    try {
      const ms = await tools.warmUp();
      ok = client.via === 'WebSocket';
      message = ok ? `WebCross 已连接（端口 ${client.link?.port}，${ms} 毫秒）` : `${port ? `端口 ${port}` : 'WebSocket'} 连不上，现在走 HTTP，照样能用`;
    } catch (err) {
      message = `WebCross 还不能用：${err.message}`;
    }
    for (const session of clients) {
      session.log(message);
      session.send({ type: 'webcross', ok, message });
    }
  };

  const server = http.createServer((request, response) => {
    if (request.url === '/api/status') {
      const config = settings.resolve();
      sendJson(response, 200, { webcross: client.endpoint, webcrossLink: client.link, ...settings.publicView(config) });
      return;
    }
    if (request.url === '/api/settings' && request.method === 'GET') {
      sendJson(response, 200, settings.publicView(settings.resolve()));
      return;
    }
    if (request.url === '/api/settings' && request.method === 'POST') {
      readBody(request)
        .then((body) => sendJson(response, 200, updateSettings(body)))
        .catch((err) => sendJson(response, 400, { error: err.message }));
      return;
    }
    if (request.url === '/api/check-key' && request.method === 'POST') {
      readBody(request)
        .then(checkKey)
        .then((result) => sendJson(response, 200, result))
        .catch((err) => sendJson(response, 400, { ok: false, message: err.message }));
      return;
    }
    if (request.url === '/api/check-webcross' && request.method === 'POST') {
      readBody(request)
        .then((body) => {
          const typed = String(body.port ?? '').trim();
          if (typed && !settings.validPort(typed)) return { ok: false, message: '端口要填 1 到 65535 之间的数字' };
          return checkWebCross(client, settings.validPort(typed));
        })
        .then((result) => sendJson(response, 200, result))
        .catch((err) => sendJson(response, 400, { ok: false, message: err.message }));
      return;
    }
    serveStatic(request, response);
  });
  // 界面一打开就叫醒 WebCross，不要等用户说完第一句话才发现它没有回应。
  let warmed = false;
  const warmUp = async (session) => {
    if (warmed) return;
    warmed = true;
    for (let i = 0; i < 3; i += 1) {
      try {
        const ms = await tools.warmUp();
        session.log(`WebCross 已就绪（${client.via}，${ms}ms）`);
        return;
      } catch (err) {
        if (err.code !== 'no-answer') {
          session.log(`WebCross 还不能用：${err.message}`);
          return;
        }
      }
    }
    session.log('WebCross 一直没有回应');
    session.send({ type: 'warning', message: 'WebCross 一直没有回应，可能卡住了。请看看它的窗口，或者重启 WebCross。' });
  };

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (socket) => {
    const session = new ClientSession(socket, {
      settings: settings.resolve,
      toolDeclarations: tools.declarations,
      toolRunner: tools,
      runs,
    });
    clients.add(session);
    session.log('对话界面已连接');
    warmUp(session);
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        session.onAudio(data).catch((err) => session.log(`音频处理失败：${err.message}`));
        return;
      }
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      // 界面偏好（用哪个麦克风）只保存，不重建语音会话。
      if (message.type === 'prefs') {
        try {
          settings.save({ micLabel: message.patch?.micLabel });
        } catch (err) {
          session.log(`偏好保存失败：${err.message}`);
        }
        return;
      }
      if (message.type === 'settings') {
        try {
          updateSettings(message.patch || {});
        } catch (err) {
          session.send({ type: 'error', message: `设置保存失败：${err.message}` });
        }
        return;
      }
      session.onControl(message).catch((err) => session.log(`控制消息处理失败：${err.message}`));
    });
    socket.on('close', () => {
      clients.delete(session);
      session.close();
      session.log('对话界面已断开');
    });
  });

  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', (err) => {
      rejectPromise(
        new Error(
          err.code === 'EADDRINUSE'
            ? `端口 ${port} 已被占用，可能已经有一个服务在运行。请先关闭它，或设置环境变量 PORT 换一个端口。`
            : `服务启动失败：${err.message}`,
        ),
      );
    });
    server.listen(port, host, () => {
      const actualPort = server.address().port;
      const config = settings.resolve();
      const keyState = config.provider === 'higgs' ? config.bosonKeySource : config.geminiKeySource;
      console.log(`对话界面：http://localhost:${actualPort}`);
      console.log(`语音模型：${settings.PROVIDERS[config.provider].label}，${KEY_STATE_TEXT[keyState]}`);
      console.log(`WebCross：${client.endpoint ? '已找到' : '未找到，请先启动 WebCross'}`);
      resolvePromise({ server, port: actualPort });
    });
  });
}

module.exports = { start };

if (require.main === module) {
  start().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
