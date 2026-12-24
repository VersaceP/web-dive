'use strict';

// “检测密钥”：用一次普通的 HTTPS 请求确认密钥能不能用，不建立语音会话、不产生费用。
const { requestJson } = require('./routes');
const settings = require('./settings');
const { cleanKey, maskKey } = settings;
const { HiggsSession, KEY_PAGE } = require('./higgs');
const { SYSTEM_PROMPT, createTools } = require('./tools');

const REALTIME_TEST_MS = 20000;
const REALTIME_PROMPT = '（这是程序启动后的连接自检，不是用户的请求）请立即调用 read_page 工具读取当前页面，不要说话。';

const QUOTA_TEXT = {
  no_billing_account: '这个 Boson 账号还没有开通计费：请先在 Boson 控制台领取免费试用额度，或绑定付款方式',
  insufficient_quota: 'Boson 账号余额不足，请到 Boson 控制台充值',
  monthly_cap_reached: '已达到你在 Boson 控制台设置的本月消费上限',
  contract_ended: 'Boson 账号的合同已到期',
};

const via = (route) => (route === 'proxy' ? '走代理' : '直连');

// 用和正式对话完全相同的配置（提示词、工具声明、音频格式）建立一次实时会话，
// 发一句文字让模型调用 read_page。只确认模型发出了调用，不真的去操作浏览器，收到后立即关闭会话。
async function testBosonRealtime(key) {
  const config = settings.resolve();
  const session = new HiggsSession({
    apiKey: key,
    model: config.higgsModel,
    systemInstruction: SYSTEM_PROMPT,
    tools: createTools(null).declarations,
    voice: config.higgsVoice,
    silenceMs: config.silenceMs,
    vadThreshold: config.vadThreshold,
  });
  const started = Date.now();
  try {
    await session.connect();
  } catch (err) {
    session.end();
    return { stage: 'connect', message: err.message };
  }
  const connectMs = Date.now() - started;
  const route = session.route;
  return new Promise((resolve) => {
    let transcript = '';
    let audioBytes = 0;
    let finished = false;
    let timer = null;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      session.end();
      resolve({ connectMs, route, transcript: transcript.trim(), audioBytes, ...result });
    };
    session.on('audio', (buffer) => {
      audioBytes += buffer.length;
    });
    session.on('outputTranscription', (text) => {
      transcript += text;
    });
    session.on('toolCall', ([call]) => finish({ stage: 'ok', tool: call.name, args: call.args }));
    session.on('serverError', (message) => finish({ stage: 'reply', message }));
    session.on('close', ({ code, reason, hint }) => finish({ stage: 'reply', message: `会话被服务端关闭（代码 ${code}）：${reason || hint || '没有说明原因'}` }));
    // 整条回复结束了还没有工具调用，说明模型能回复但不会调工具。
    session.on('turnComplete', () => setTimeout(() => finish({ stage: 'tool' }), 300));
    timer = setTimeout(() => finish({ stage: 'timeout' }), REALTIME_TEST_MS);
    session.sendText(REALTIME_PROMPT);
  });
}

function describeRealtime(result, name) {
  const via = result.route === 'proxy' ? '走代理' : '直连';
  const connected = `实时会话 ${(result.connectMs / 1000).toFixed(1)} 秒连上（${via}）`;
  const said = result.transcript ? `，模型说：“${result.transcript.slice(0, 60)}”` : '';
  switch (result.stage) {
    case 'ok':
      return { ok: true, message: `全部正常：密钥有效（${name}），${connected}，模型能正常调用工具（${result.tool}）。` };
    case 'connect':
      return { ok: false, message: `密钥本身有效（${name}），但实时会话连不上：${result.message}` };
    case 'reply':
      return { ok: false, message: `密钥有效、${connected}，但模型回复时出错：${result.message}` };
    case 'tool':
      return { ok: false, message: `密钥有效、${connected}，模型也回复了${said}，但没有调用工具，所以操作不了浏览器。` };
    default:
      return {
        ok: false,
        message: `密钥有效、${connected}，但 ${REALTIME_TEST_MS / 1000} 秒内模型没有任何回复${result.audioBytes ? `（只收到 ${result.audioBytes} 字节音频）` : ''}${said}。`,
      };
  }
}

async function checkBoson(rawKey) {
  const key = cleanKey(rawKey);
  if (!key) return { ok: false, message: '还没有填写 Boson API Key' };
  const shape = key.startsWith('bai-') ? '' : '这把密钥不是以 bai- 开头的，而 Boson 的密钥都以 bai- 开头，可能填成了别的密钥（比如 Gemini 的）。';
  let result;
  try {
    result = await requestJson('https://api.boson.ai/v1/audio/voices', { headers: { Authorization: `Bearer ${key}` } });
  } catch (err) {
    return { ok: false, message: `${err.message}。请检查网络和代理` };
  }
  const { status, body, route } = result;
  const error = body?.error || {};
  const name = maskKey(key);
  if (status >= 200 && status < 300) {
    const realtime = await testBosonRealtime(key);
    console.log(`[检测] Higgs 实时会话自检：${JSON.stringify({ ...realtime, transcript: realtime.transcript?.slice(0, 80) })}`);
    return describeRealtime(realtime, name);
  }
  if (status === 401) {
    return { ok: false, message: `${shape}Boson 不认这把密钥（${name}，HTTP 401）。请到 ${KEY_PAGE} 确认它还在，或新建一把，完整复制后重新填写` };
  }
  if (status === 429) {
    if (error.type === 'insufficient_quota' || QUOTA_TEXT[error.code]) {
      return { ok: false, message: `密钥本身有效（${name}），但${QUOTA_TEXT[error.code] || QUOTA_TEXT.insufficient_quota}（HTTP 429 ${error.code || error.type}）` };
    }
    return { ok: false, message: `密钥本身有效（${name}），但请求太频繁被限流（HTTP 429），过一两分钟再试` };
  }
  if (status === 403) return { ok: false, message: `密钥（${name}）被拒绝使用这个接口（HTTP 403）：${error.message || '没有权限'}` };
  return { ok: false, message: `Boson 返回 HTTP ${status}：${error.message || '未知错误'}` };
}

async function checkGemini(rawKey) {
  const key = cleanKey(rawKey);
  if (!key) return { ok: false, message: '还没有配置 Gemini API Key' };
  let result;
  try {
    result = await requestJson('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', {
      headers: { 'x-goog-api-key': key },
    });
  } catch (err) {
    return { ok: false, message: `${err.message}。请检查网络和代理` };
  }
  const { status, body, route } = result;
  const error = body?.error || {};
  const name = maskKey(key);
  const reason = JSON.stringify(error.details || '').match(/API_KEY_[A-Z_]+/)?.[0] || error.status || '';
  if (status >= 200 && status < 300) {
    return { ok: true, message: `Gemini 密钥有效（${name}，${via(route)}）。账号额度是否用完要实际连接时才能知道` };
  }
  if (status === 400 || status === 401) return { ok: false, message: `Google 不认这把密钥（${name}，HTTP ${status} ${reason}）。请到 https://aistudio.google.com/apikey 确认它还在，点复制按钮完整复制后重新填写；刚新建的要等一分钟` };
  if (status === 403) return { ok: false, message: `密钥（${name}）被拒绝（HTTP 403 ${reason}）：${error.message || ''}` };
  if (status === 429) return { ok: false, message: `密钥（${name}）的配额已用完或请求太频繁（HTTP 429）` };
  return { ok: false, message: `Google 返回 HTTP ${status}：${error.message || '未知错误'}` };
}

module.exports = { checkBoson, checkGemini, testBosonRealtime };
