'use strict';

// 桌面版入口：在程序内部启动本机服务，用独立窗口显示界面，不需要再打开浏览器。

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, Menu, dialog, session, shell, systemPreferences } = require('electron');

const SMOKE = process.env.VOICE_DEMO_SMOKE === '1';
// 自测时不显示窗口（离屏渲染）。
const HIDDEN = SMOKE || process.env.VOICE_DEMO_HIDDEN === '1';
const PROXY_VARS = ['GEMINI_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];
const LOG_LIMIT = 1024 * 1024;
const PRODUCT = 'Web dive';
const IS_MAC = process.platform === 'darwin';
// 1.4.0 以前的产品名，设置和密钥存在用它命名的文件夹里。
const OLD_PRODUCT = '语音浏览器助手';

let mainWindow = null;

// 用户数据目录跟着产品名走，要在申请单实例锁之前定下来。
app.setPath('userData', path.join(app.getPath('appData'), PRODUCT));

// 已经有一个窗口在运行时，第二次双击只把原来的窗口切到前面。
if (!app.requestSingleInstanceLock()) app.exit(0);

// Windows 上运行日志放在 exe 旁边，方便找到；那里写不了时、以及在 macOS 上，放在用户数据目录。第一次会带上旧版本留下的日志。
function pickLogFile() {
  const old = path.join(app.getPath('userData'), 'app.log');
  const exeDir = process.env.PORTABLE_EXECUTABLE_DIR;
  if (!exeDir) return old;
  const file = path.join(exeDir, 'Web dive 日志.txt');
  try {
    if (!fs.existsSync(file) && fs.existsSync(old)) fs.copyFileSync(old, file);
    fs.appendFileSync(file, '');
    return file;
  } catch {
    return old;
  }
}

// 日志里有用户说的话、模型的回复和每一步操作，没有密钥，输入框里填的内容和长号码只记字数。
function setupLog() {
  const file = pickLogFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_LIMIT) fs.renameSync(file, file.replace(/(\.\w+)$/, '-旧$1'));
  } catch {
    // 日志写不了不影响使用
  }
  process.env.WEB_DIVE_PAGE_LOG = path.join(path.dirname(file), 'Web dive 页面记录');
  process.env.WEB_DIVE_TALK_LOG = path.join(path.dirname(file), 'Web dive 对话记录');
  process.env.WEB_DIVE_RUN_LOG = path.join(path.dirname(file), 'Web dive 运行记录');
  for (const level of ['log', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      original(...args);
      const at = new Date();
      fs.appendFile(file, `${at.toLocaleString('zh-CN', { hour12: false })}.${String(at.getMilliseconds()).padStart(3, '0')} ${args.map(String).join(' ')}\n`, () => {});
    };
  }
  return file;
}

// 配置放在用户数据目录（Windows：%APPDATA%\Web dive，macOS：~/Library/Application Support/Web dive），移动或更新程序都不会丢。
// 第一次运行时沿用旧版本保存的设置和密钥；没有的话，再找 exe 旁边网页版的 config.local.json。
function prepareConfig() {
  const file = path.join(app.getPath('userData'), 'config.local.json');
  if (!fs.existsSync(file)) {
    const exeDir = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath);
    const legacy = [path.join(app.getPath('appData'), OLD_PRODUCT, 'config.local.json'), path.join(exeDir, 'config.local.json')].find((item) => fs.existsSync(item));
    try {
      if (legacy) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.copyFileSync(legacy, file);
        console.log(`已沿用 ${legacy} 里的设置`);
      }
    } catch (err) {
      console.warn(`复制旧配置失败：${err.message}`);
    }
  }
  process.env.VOICE_DEMO_CONFIG = file;
}

// 双击启动时没有终端里的 HTTPS_PROXY，这里改为读取系统代理
// （Clash 等工具打开“系统代理”后就有）。已经设置了代理环境变量时以环境变量为准。
async function detectProxy() {
  if (PROXY_VARS.some((name) => process.env[name])) return;
  try {
    const rule = await session.defaultSession.resolveProxy('https://api.boson.ai');
    const match = /(?:^|;)\s*(?:PROXY|HTTPS)\s+([^;\s]+)/i.exec(rule);
    if (match) {
      process.env.HTTPS_PROXY = `http://${match[1]}`;
      console.log(`使用系统代理 ${match[1]}`);
    }
  } catch (err) {
    console.warn(`读取系统代理失败：${err.message}`);
  }
}

const isLocal = (url) => {
  try {
    const { hostname } = new URL(url);
    return hostname === '127.0.0.1' || hostname === 'localhost';
  } catch {
    return false;
  }
};

// 只允许本程序自己的界面使用麦克风。
function setupPermissions() {
  session.defaultSession.setPermissionRequestHandler(async (contents, permission, callback, details) => {
    const allowed = permission === 'media' && isLocal(details?.requestingUrl || contents.getURL());
    // macOS 要由系统再问用户一次。
    callback(allowed && (!IS_MAC || (await systemPreferences.askForMediaAccess('microphone').catch(() => false))));
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, origin) => permission === 'media' && isLocal(origin));
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    // 竖长条，方便放在 WebCross 旁边。
    width: 460,
    height: 860,
    minWidth: 360,
    minHeight: 560,
    title: PRODUCT,
    icon: path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    backgroundColor: '#000000',
    // 用界面自己的标题栏，系统的最小化、最大化、关闭按钮叠在上面（Windows 在右，macOS 在左）。高度和 style.css 里的 --bar 一致。
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#000000', symbolColor: '#c9ced3', height: 48 },
    ...(IS_MAC ? { trafficLightPosition: { x: 16, y: 17 } } : {}),
    show: false,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, offscreen: HIDDEN },
  });
  mainWindow.once('ready-to-show', () => {
    if (!HIDDEN) mainWindow.show();
  });
  // 页面里的外部链接（比如 Boson 控制台）用系统默认浏览器打开。
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/i.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (target.startsWith(url)) return;
    event.preventDefault();
    if (/^https?:/i.test(target)) shell.openExternal(target);
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.loadURL(url);
}

// 自测模式：不显示窗口，检查界面能否加载、能否连上本机服务、“检测密钥”能否返回结果，然后截图退出。
function runSmoke(shotFile) {
  mainWindow.webContents.once('did-finish-load', async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const js = (code) => mainWindow.webContents.executeJavaScript(code);
    try {
      await wait(1200);
      const before = await js(`({ status: document.getElementById('status').textContent, model: document.getElementById('modelLabel').textContent })`);
      const mic = await js(`navigator.permissions.query({ name: 'microphone' }).then((p) => p.state).catch((e) => 'error: ' + e.message)`);
      await js(`document.getElementById('settingsToggle').click(); document.getElementById('bosonCheck').click(); true`);
      let result = '';
      for (let i = 0; i < 70 && (!result || result.startsWith('正在检测')); i += 1) {
        await wait(500);
        result = await js(`document.getElementById('bosonResult').textContent`);
      }
      const placeholder = await js(`document.getElementById('bosonKey').placeholder`);
      if (shotFile) fs.writeFileSync(shotFile, (await mainWindow.webContents.capturePage()).toPNG());
      console.log(`SMOKE ${JSON.stringify({ ...before, mic, placeholder, keyCheck: result, proxy: process.env.HTTPS_PROXY || '', config: process.env.VOICE_DEMO_CONFIG })}`);
    } catch (err) {
      console.log(`SMOKE_FAIL ${err.message}`);
    }
    app.quit();
  });
}

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.on('window-all-closed', () => app.quit());

app.whenReady().then(async () => {
  // macOS 上没有菜单，复制、粘贴、退出的快捷键就都不能用。
  Menu.setApplicationMenu(IS_MAC ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]) : null);
  setupLog();
  prepareConfig();
  await detectProxy();
  setupPermissions();
  let started;
  try {
    // 必须在设置好 VOICE_DEMO_CONFIG 之后再加载服务端代码。
    const { start } = require('../src/server');
    started = await start({ port: Number(process.env.PORT) || 0, host: '127.0.0.1' });
  } catch (err) {
    dialog.showErrorBox(`${PRODUCT} 启动失败`, err.message);
    app.quit();
    return;
  }
  createWindow(`http://127.0.0.1:${started.port}/`);
  if (SMOKE) runSmoke(process.env.VOICE_DEMO_SMOKE_SHOT);
});
