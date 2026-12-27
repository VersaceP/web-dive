'use strict';

const { EventEmitter } = require('node:events');
const { connectSocket } = require('./routes');

const LIVE_HOST = process.env.GEMINI_LIVE_URL || 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const CLOSE_HINTS = {
  1007: '会话配置无效',
  1008: '鉴权失败、模型不可用或会话空闲超时，请检查 API Key',
  1011: '服务端错误或配额已用完',
};

const KNOWN_REASONS = [
  [/prepayment credits|credits.*depleted/i, 'Google 认这把密钥，但它所在的项目没有预付额度。请在 https://aistudio.google.com/billing 购买，并确认密钥所在的项目用的是同一个结算账号'],
  [/API key not valid/i, '密钥无效，请在设置里检查 Gemini API Key'],
  [/quota|RESOURCE_EXHAUSTED/i, '接口配额已用完，请稍后再试或查看账号配额'],
];

function reasonHint(reason) {
  const known = KNOWN_REASONS.find(([pattern]) => pattern.test(reason || ''));
  return known ? `。${known[1]}` : '';
}

// 用操作结果打断模型说话以后，它已经在路上的那点尾巴最多丢这么久。
const TAIL_MS = Number(process.env.TAIL_MS) || 2000;
// 点停止时，已经请它做的下一步最多丢这么久。
const UNWANTED_MS = 5000;
// 对话超过这么多 tokens，服务端就删掉最早的内容，留下最近的。
const COMPRESS_AT = 100000;
const COMPRESS_TO = 40000;
// 估算对话长度用：提示词加工具约 2000，页面原文每个字约 0.6（一片 8000 字，实测 4850）。
const BASE_TOKENS = 2000;
const TOKENS_PER_CHAR = 0.6;

class LiveSession extends EventEmitter {
  constructor({ apiKey, model, systemInstruction, tools, voice, thinkingLevel, silenceMs }) {
    super();
    this.apiKey = apiKey;
    this.model = model;
    this.systemInstruction = systemInstruction;
    this.tools = tools;
    this.voice = voice;
    this.thinkingLevel = thinkingLevel;
    // 低、中、高档：在后台边想边做，每说完一句就结束一轮，全部做完才标 IDLE。
    this.deep = ['LOW', 'MEDIUM', 'HIGH'].includes(thinkingLevel);
    this.silenceMs = silenceMs;
    // 只用于低、中、高档：自己估算的对话长度，见 grow。
    this.size = BASE_TOKENS;
    this.ws = null;
    this.state = 'idle';
    this.connecting = null;
    this.hasVad = false;
    this.generating = false;
    // Gemini 没有取消回复的指令：打断后把这一轮剩下的内容丢弃，直到它结束。
    this.dropping = false;
    // 这一轮里已经开口说话了。
    this.speaking = false;
    // 什么时候用操作结果打断了它，0 表示没有。
    this.cutAt = 0;
    // 结果或文字交了，它还没有回应。这时用户叫停，那次回应也不要了。
    this.owed = false;
    this.unwantedUntil = 0;
  }

  // 刚用操作结果打断了它，还没等到它停下来。
  get cutting() {
    return Date.now() - this.cutAt < TAIL_MS;
  }

  get isOpen() {
    return this.state === 'open';
  }

  setupMessage() {
    const generationConfig = {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } } },
    };
    if (this.deep) generationConfig.thinkingConfig = { thinkingLevel: this.thinkingLevel };
    return {
      setup: {
        model: `models/${this.model}`,
        systemInstruction: { parts: [{ text: this.systemInstruction }] },
        generationConfig,
        // 这几档只收异步的工具，官方要求每个都写明。
        tools: [{ functionDeclarations: this.deep ? this.tools.map((tool) => ({ ...tool, behavior: 'NON_BLOCKING' })) : this.tools }],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        realtimeInputConfig: {
          automaticActivityDetection: { silenceDurationMs: this.silenceMs },
        },
        // 它不写摘要，要记住的事由 handover.js 交接。
        contextWindowCompression: { triggerTokens: COMPRESS_AT, slidingWindow: { targetTokens: COMPRESS_TO } },
      },
    };
  }

  connect() {
    if (this.connecting) return this.connecting;
    this.state = 'connecting';
    this.connecting = this.openConnection();
    return this.connecting;
  }

  async openConnection() {
    try {
      const { ws, route } = await connectSocket(`${LIVE_HOST}?key=${encodeURIComponent(this.apiKey)}`, {
        label: ' Gemini Live API',
        describe: (err) => `${err.message}${reasonHint(err.reason)}`,
        onOpen: (socket) => socket.send(JSON.stringify(this.setupMessage())),
        onMessage: (socket, message) => {
          this.handle(message);
          return Boolean(message.setupComplete);
        },
      });
      this.ws = ws;
      this.route = route;
      this.state = 'open';
      this.wasOpen = true;
      ws.on('message', (data) => {
        try {
          this.handle(JSON.parse(data.toString()));
        } catch {
          // 忽略无法解析的消息
        }
      });
      ws.on('error', (err) => this.emit('socketError', err));
      ws.on('close', (code, reason) => {
        this.state = 'closed';
        this.reason = String(reason || '').slice(0, 1200);
        this.emit('close', { code, reason: this.reason, hint: CLOSE_HINTS[code] || '' });
      });
      this.emit('open');
      return this;
    } catch (err) {
      this.state = 'error';
      this.connecting = null;
      if (err.unreachable) err.message += '。还没有连到 Google，和密钥无关';
      throw err;
    }
  }

  // 记进运行日志，方便查“为什么停了”和用量。声音和文字不记。
  note({ serverContent: content = {}, toolCall, toolCallCancellation, goAway, usageMetadata: used, error }) {
    const events = [
      toolCall && `toolCall ${(toolCall.functionCalls || []).map(({ name }) => name).join('、')}`,
      content.generationComplete && 'generationComplete',
      content.interrupted && 'interrupted',
      content.turnComplete && `turnComplete${content.interactionStatus ? ` ${content.interactionStatus}` : ''}`,
      content.waitingForInput && 'waitingForInput',
      toolCallCancellation && 'toolCallCancellation',
      goAway && `goAway ${goAway.timeLeft || ''}`,
      error && `error ${error.message || ''}`,
    ].filter(Boolean);
    if (events.length) console.log(`[Gemini] ${events.join('，')}`);
    if (!used) return;
    if (used.promptTokenCount && !this.deep) this.emit('context', used.promptTokenCount);
    const { promptTokenCount: input = 0, cachedContentTokenCount: cached = 0, responseTokenCount: output = 0, thoughtsTokenCount: thought = 0 } = used;
    const line = `${this.deep ? '这一轮输入合计' : '上下文'} ${input} tokens（缓存 ${cached}），输出 ${output}${thought ? `，思考 ${thought}` : ''}`;
    if (line !== this.lastUsage) console.log(`[Gemini] ${line}`);
    this.lastUsage = line;
  }

  // 低、中、高档报的用量是一轮里几次请求的合计，简短应答又单独算，都不是对话的长度。
  // 所以按发给它的字数估算；估计到了压缩线，就当服务端已经压缩。
  grow(text) {
    if (!this.deep) return;
    this.size += text.length * TOKENS_PER_CHAR;
    if (this.size > COMPRESS_AT) this.size = COMPRESS_TO;
    this.emit('context', Math.round(this.size), { estimated: true });
  }

  handle(message) {
    const content = message.serverContent;
    this.note(message);
    if (content?.modelTurn || content?.outputTranscription || message.toolCall) this.generating = true;
    if (content?.outputTranscription?.text || content?.modelTurn?.parts?.some((part) => part.inlineData?.data)) this.speaking = true;
    const unwanted = !this.dropping && Date.now() < this.unwantedUntil;
    const skip = this.dropping || unwanted || this.cutting;
    if (message.toolCall || (!skip && (content?.modelTurn || content?.outputTranscription))) this.owed = false;
    if (content) {
      if (content.inputTranscription?.text || content.interimInputTranscription?.text) this.unwantedUntil = 0;
      for (const part of skip ? [] : content.modelTurn?.parts || []) {
        if (part.inlineData?.data) this.emit('audio', Buffer.from(part.inlineData.data, 'base64'));
        if (part.text) this.emit('text', part.text);
      }
      if (content.interimInputTranscription?.text) {
        this.emit('inputTranscription', { text: content.interimInputTranscription.text, final: false });
      }
      if (content.inputTranscription?.text) {
        this.emit('inputTranscription', { text: content.inputTranscription.text, final: true });
      }
      if (content.outputTranscription?.text && !skip) this.emit('outputTranscription', content.outputTranscription.text);
      if (content.interrupted || content.turnComplete) {
        // 用户打字改口时，这边已经自己停掉了上一轮：它随后发来的“被打断”说的是旧的那轮，不能拿来结束新任务。
        const ours = this.dropping || (unwanted && this.generating);
        if (unwanted && this.generating) this.unwantedUntil = 0;
        // 是操作结果打断的，不是用户插话：任务照常往下做。
        const { cutting } = this;
        const cancelled = ours || (Boolean(content.interrupted) && !cutting);
        this.generating = false;
        this.dropping = false;
        this.speaking = false;
        this.cutAt = 0;
        if (content.interrupted && !ours && !cutting) this.emit('interrupted');
        const status = content.interactionStatus;
        if (content.turnComplete) this.emit('turnComplete', { cancelled, more: Boolean(status) && status !== 'IDLE', final: this.deep && status === 'IDLE' });
      }
    }
    if (message.toolCall?.functionCalls?.length && !this.dropping && !unwanted) this.emit('toolCall', message.toolCall.functionCalls);
    if (message.toolCallCancellation?.ids?.length) this.emit('toolCallCancellation', message.toolCallCancellation.ids);
    if (message.voiceActivity?.type) this.emit('voiceActivity', message.voiceActivity.type);
    if (message.goAway) this.emit('goAway');
    if (message.error) this.emit('serverError', message.error.message || '服务端返回了错误');
  }

  send(message) {
    if (!this.isOpen) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  sendAudio(pcm16Buffer) {
    return this.send({
      realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: pcm16Buffer.toString('base64') } },
    });
  }

  sendText(text) {
    this.unwantedUntil = 0;
    this.owed = true;
    this.grow(text);
    return this.send({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true } });
  }

  // 操作一做完，结果马上交。模型可以边操作边说话，默认要等它说完才理会结果；
  // 所以它正在说话时带上 INTERRUPT：停下没说完的话，立刻接着做。还有别的步骤没做完（reply 为 false）就先不打断。
  // 用户已经叫停的（quiet）带上 SILENT：只让它知道，不请它继续。低、中、高档不支持这两种，带上会报错。
  sendToolResponses(responses, { reply = true, quiet = false } = {}) {
    const able = !this.deep;
    const cut = able && reply && !quiet && this.speaking && !this.dropping;
    const scheduling = cut ? 'INTERRUPT' : able && quiet ? 'SILENT' : '';
    if (!quiet) this.owed = true;
    if (cut) {
      this.cutAt = Date.now();
      console.log('[Gemini] 它还在说话，用操作结果打断，让它接着做');
    }
    const sent = this.send({ toolResponse: { functionResponses: scheduling ? responses.map((one) => ({ ...one, scheduling })) : responses } });
    this.grow(JSON.stringify(responses.map(({ response }) => response)));
    return sent;
  }

  cancel() {
    this.cutAt = 0;
    if (this.owed) this.unwantedUntil = Date.now() + UNWANTED_MS;
    this.owed = false;
    this.dropping = this.generating;
    return this.dropping;
  }

  end() {
    const socket = this.ws;
    this.ws = null;
    this.state = 'idle';
    this.connecting = null;
    if (socket && socket.readyState < 2) socket.close(1000, 'client closed');
  }
}

module.exports = { LiveSession };
