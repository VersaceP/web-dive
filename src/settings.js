'use strict';

const fs = require('node:fs');
const path = require('node:path');

// 桌面版会把配置放到用户数据目录（由 VOICE_DEMO_CONFIG 指定），网页版仍放在项目根目录。
const FILE = process.env.VOICE_DEMO_CONFIG || path.join(__dirname, '..', 'config.local.json');
const PROVIDERS = {
  gemini: { label: 'Gemini Live 1', model: 'gemini-live-1' },
  higgs: { label: 'Higgs Realtime 1.5', model: 'higgs-realtime-1.5' },
};

function readSaved() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeSaved(next) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, `${JSON.stringify(next, null, 2)}\n`);
}

// 从网页复制密钥时常带上空格、换行、零宽字符、引号或 “Bearer ” 前缀，服务端会因此判定密钥无效。
function cleanKey(value) {
  return String(value || '')
    .replace(/[\s​-‍⁠﻿]/g, '')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/^Bearer/i, '');
}

// 界面上只显示密钥的头尾几位，方便确认用的是哪一把，不显示完整密钥。
function maskKey(key) {
  if (!key) return '';
  if (key.length <= 12) return `${key.slice(0, 2)}…，${key.length} 位`;
  return `${key.slice(0, 4)}…${key.slice(-4)}，${key.length} 位`;
}

// 说话检测灵敏度对应的 Boson VAD 门槛，0 到 1，越低越灵敏。normal 就是 Boson 的默认值 0.85。
// 1.3.0 和 1.4.0 默认 0.5，太容易被噪音触发，所以换了设置项的名字，不沿用旧的 vadThreshold。
const VAD_LEVELS = { high: 0.5, normal: 0.85, low: 0.93 };
// 思考强度，照两家官方文档的档位，第一次用时 Gemini 选中档，Higgs 打开。Gemini 的 MINIMAL 最快，和不带这个参数一样；Higgs 只有开和关。
const THINKING = { gemini: ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'], higgs: ['on', 'off'] };
const THINKING_DEFAULT = { gemini: 'MEDIUM', higgs: 'on' };
const pickThinking = (who, ...values) => values.find((value) => THINKING[who].includes(value)) || THINKING_DEFAULT[who];

function clampThreshold(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(Math.max(number, 0.05), 0.99) : null;
}

// WebCross 的 WebSocket 端口。空着就自动找。
function validPort(value) {
  const text = String(value ?? '').trim();
  const port = Number(text);
  return /^\d{1,5}$/.test(text) && port >= 1 && port <= 65535 ? port : null;
}

function geminiEnvKey() {
  return cleanKey(process.env.GEMINI_API_KEY || process.env.GOOGLE_GEMINI || process.env.GOOGLE_API_KEY || '');
}

// 密钥优先级：在设置里手动填写的 > 系统环境变量。
function resolve() {
  const saved = readSaved();
  const savedGemini = cleanKey(saved.geminiApiKey);
  const savedBoson = cleanKey(saved.bosonApiKey);
  const envGemini = geminiEnvKey();
  const envBoson = cleanKey(process.env.BOSON_API_KEY || '');
  const provider = PROVIDERS[saved.provider] ? saved.provider : 'gemini';
  return {
    provider,
    geminiApiKey: savedGemini || envGemini,
    geminiKeySource: savedGemini ? 'saved' : envGemini ? 'env' : 'none',
    bosonApiKey: savedBoson || envBoson,
    bosonKeySource: savedBoson ? 'saved' : envBoson ? 'env' : 'none',
    geminiModel: process.env.GEMINI_MODEL || PROVIDERS.gemini.model,
    higgsModel: process.env.BOSON_MODEL || PROVIDERS.higgs.model,
    geminiVoice: process.env.VOICE || 'Puck',
    // 留空时不在会话配置里指定音色，由服务端使用默认音色 mary，也就不会触发服务端的音色校验。
    higgsVoice: String(process.env.BOSON_VOICE || '').trim(),
    geminiThinking: pickThinking('gemini', saved.geminiThinking, (process.env.THINKING_LEVEL || '').trim().toUpperCase()),
    higgsThinking: pickThinking('higgs', saved.higgsThinking),
    // 停顿多久算说完。太短会把一句话切成几段，每一段都被当成新的指令。
    silenceMs: Number(process.env.SILENCE_MS) || 500,
    // 用户选的麦克风名称，空字符串表示跟随系统默认设备。设备 id 每次启动都会变，所以按名称记。
    micLabel: typeof saved.micLabel === 'string' ? saved.micLabel : '',
    // 它说话时也在听，可以随时打断。
    bargeIn: saved.bargeIn !== false,
    webcrossPort: validPort(saved.webcrossPort),
    vadLevel: VAD_LEVELS[saved.vadLevel] ? saved.vadLevel : 'normal',
    vadThreshold: VAD_LEVELS[saved.vadLevel] ?? clampThreshold(process.env.BOSON_VAD_THRESHOLD) ?? VAD_LEVELS.normal,
  };
}

// 日志和运行记录里写明用的是哪一档，方便比较。
const THINKING_LABELS = { MINIMAL: '最低', LOW: '低', MEDIUM: '中', HIGH: '高', on: '开', off: '关' };
const thinkingOf = (config) => THINKING_LABELS[config.provider === 'higgs' ? config.higgsThinking : config.geminiThinking];

// 每个服务上次连接成功的线路（直连或代理），重启后继续沿用。
function loadRoutes() {
  const routes = readSaved().routes;
  return routes && typeof routes === 'object' ? routes : {};
}

function saveRoute(host, route) {
  const next = { ...readSaved() };
  next.routes = { ...loadRoutes(), [host]: route };
  writeSaved(next);
}

function save(patch) {
  const current = readSaved();
  const next = { ...current };
  if (patch.provider && PROVIDERS[patch.provider]) next.provider = patch.provider;
  if (VAD_LEVELS[patch.vadLevel]) next.vadLevel = patch.vadLevel;
  if (THINKING.gemini.includes(patch.geminiThinking)) next.geminiThinking = patch.geminiThinking;
  if (THINKING.higgs.includes(patch.higgsThinking)) next.higgsThinking = patch.higgsThinking;
  if (typeof patch.micLabel === 'string') next.micLabel = patch.micLabel.slice(0, 200);
  if (typeof patch.bargeIn === 'boolean') next.bargeIn = patch.bargeIn;
  if (patch.webcrossPort !== undefined) {
    const port = validPort(patch.webcrossPort);
    if (port) next.webcrossPort = port;
    else if (!String(patch.webcrossPort ?? '').trim()) delete next.webcrossPort;
    else throw new Error('WebCross 端口要填 1 到 65535 之间的数字');
  }
  for (const key of ['geminiApiKey', 'bosonApiKey']) {
    if (typeof patch[key] !== 'string') continue;
    const value = cleanKey(patch[key]);
    if (value) next[key] = value;
    else delete next[key];
  }
  writeSaved(next);
  return resolve();
}

// 发给界面的信息只包含“是否已配置”和打码后的头尾几位，不包含密钥本身。
function publicView(settings) {
  return {
    provider: settings.provider,
    providers: PROVIDERS,
    geminiKeySource: settings.geminiKeySource,
    bosonKeySource: settings.bosonKeySource,
    geminiKeyHint: maskKey(settings.geminiApiKey),
    bosonKeyHint: maskKey(settings.bosonApiKey),
    bosonKeyLooksWrong: Boolean(settings.bosonApiKey) && !settings.bosonApiKey.startsWith('bai-'),
    webcrossPort: settings.webcrossPort,
    geminiThinking: settings.geminiThinking,
    higgsThinking: settings.higgsThinking,
    vadLevel: settings.vadLevel,
    micLabel: settings.micLabel,
    bargeIn: settings.bargeIn,
  };
}

module.exports = { resolve, save, publicView, thinkingOf, validPort, PROVIDERS, loadRoutes, saveRoute, cleanKey, maskKey, FILE };
