'use strict';

const { EventEmitter } = require('node:events');
const { connectSocket } = require('./routes');
const { maskKey } = require('./settings');

// BOSON_REALTIME_URL 只用于本机测试时指向模拟服务端。
const HIGGS_HOST = process.env.BOSON_REALTIME_URL || 'wss://api.boson.ai/v1/realtime';
const KEY_PAGE = 'https://www.boson.ai/workspace/api-key';
// 这几种只是时机问题，不用告诉用户：用户还在说话、上一条回复还没结束、要取消的回复刚好已经结束。
const IGNORED_ERROR_CODES = new Set(['user_speech_in_progress', 'voice_output_task_ongoing', 'response_not_active', 'response_id_mismatch', 'invalid_tool_call_id', 'image_input_not_supported', 'image_format_not_supported', 'image_size_limit_exceeded']);
// 同一条回复里的几个工具是陆续到的，实测最多隔 0.13 秒。这么久没有新的，就当作到齐了。
const MORE_CALLS_MS = Number(process.env.MORE_CALLS_MS) || 300;
// 不在日志里逐条记录的高频事件。
const QUIET_EVENTS = /\.delta$/;
const INPUT_BYTES_PER_MS = 32; // 16kHz 单声道 PCM16
const OUTPUT_BYTES_PER_MS = 48; // 24kHz 单声道 PCM16
// 音色校验失败或被限流时，隔一会儿再试，最多两次。
const RETRY_DELAYS_MS = [1500, 4000];
const QUOTA_TEXT = {
  no_billing_account: 'Boson 账号还没有开通计费：请先在 Boson 控制台领取免费试用额度，或绑定付款方式',
  insufficient_quota: 'Boson 账号余额不足，请到 Boson 控制台充值',
  monthly_cap_reached: '已达到你在 Boson 控制台设置的本月消费上限，下月初自动恢复，或到控制台调高上限',
  contract_ended: 'Boson 账号的合同已到期，请联系 Boson',
};
const CLOSE_HINTS = {
  1009: '单条消息超过 32 MB',
  1013: 'Boson 的并发连接数已满，请稍后再试',
  3000: '密钥无效或已过期',
  4429: '账号余额或额度不足，请到 Boson 控制台充值',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 工具声明沿用了 Gemini 的写法（类型是大写的 OBJECT、STRING），Boson 要的是标准 JSON Schema（小写）。
function toJsonSchema(schema) {
  if (Array.isArray(schema)) return schema.map(toJsonSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'type' && typeof value === 'string') out.type = value.toLowerCase();
    else if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, toJsonSchema(child)]));
    } else if (key === 'items') out.items = toJsonSchema(value);
    else out[key] = value;
  }
  if (out.type === 'object' && !out.properties) out.properties = {};
  return out;
}

function parseArguments(text) {
  try {
    return JSON.parse(text || '{}') || {};
  } catch {
    return {};
  }
}

// 把服务端的错误归类，并换成能直接照着处理的中文说明。
function explain(error, voice) {
  const original = String(error?.message || error?.code || '服务端返回了错误');
  const code = error?.code || '';
  if (error?.type === 'insufficient_quota' || QUOTA_TEXT[code]) {
    return { kind: 'quota', fatal: true, message: `${QUOTA_TEXT[code] || QUOTA_TEXT.insufficient_quota}（${original}）` };
  }
  if (error?.type === 'authentication_error' || code === 'invalid_api_key') {
    return { kind: 'auth', fatal: true, message: `Boson 不认这个密钥（${original}）` };
  }
  if (/validate voice/i.test(original)) {
    const limited = /\b429\b/.test(original);
    return {
      kind: 'voice',
      fatal: false,
      message: limited
        ? `Boson 校验音色${voice ? `“${voice}”` : ''}时被拒绝（HTTP 429）：可能是请求太频繁被限流，也可能是账号额度或计费有问题。请在“设置”里点“检测密钥”确认（${original}）`
        : `Boson 无法使用音色${voice ? `“${voice}”` : ''}（${original}）`,
    };
  }
  if (error?.type === 'rate_limit_error' || code === 'rate_limit_exceeded') {
    return { kind: 'rate', fatal: false, message: `Boson 请求太频繁被限流，请稍后再试（${original}）` };
  }
  return { kind: 'other', fatal: false, message: original };
}

class HiggsSession extends EventEmitter {
  constructor({ apiKey, model, systemInstruction, tools, voice, thinking, silenceMs, vadThreshold }) {
    super();
    this.apiKey = apiKey;
    this.model = model || 'higgs-realtime-1.5';
    this.systemInstruction = systemInstruction;
    this.tools = tools;
    this.voice = voice || '';
    this.silenceMs = silenceMs;
    this.vadThreshold = vadThreshold || 0.85;
    // 会告诉我们用户什么时候开始和结束说话。
    this.hasVad = true;
    this.ws = null;
    this.state = 'idle';
    this.connecting = null;
    this.userSpeaking = false;
    // 正在生成的回复，以及已经作废、后续内容一律丢弃的回复。
    this.responseId = null;
    this.dropped = new Set();
    // 模型还在说话时工具就做完了：不等它说完，马上请它接着做（见 cutSoon）。
    this.replyWanted = null;
    this.cutTimer = null;
    this.lastCallAt = 0;
    // 用户开口时正在生成、服务端还没有说它结束的那条回复。
    this.overtaken = null;
    // 默认会先想再做（官方默认值，听指令更准）；接着做简单步骤时，单独要求这一次不思考。只有 1.5 能开关思考。
    this.askedQuick = false;
    this.canThink = this.model.startsWith('higgs-realtime-1.5');
    // 用户在设置里关掉了思考：整个会话都不想。
    this.neverThink = this.canThink && thinking === 'off';
    // 能不能看图：截图要直接给它看。也只有 1.5 可以。
    this.canSee = this.canThink;
    // 最近一次交给模型的工具结果，太长被退回时用来缩短重发。
    this.lastOutput = null;
    // 最近一段语音回复收到了多少毫秒，打断时用来告诉服务端实际播到哪里。
    this.item = { id: null, index: 0, ms: 0 };
    this.connectError = null;
    this.rateRetried = false;
    // 已经交给上层执行的工具调用，避免同一个调用执行两次。
    this.seenCalls = new Set();
    this.callNames = new Map();
  }

  get isOpen() {
    return this.state === 'open';
  }

  sessionConfig() {
    const output = { format: { type: 'audio/pcm', rate: 24000 } };
    // 不指定音色时服务端使用默认音色 mary；只有明确设置了 BOSON_VOICE 才发送。
    if (this.voice) output.voice = this.voice;
    return {
      type: 'realtime',
      model: this.model,
      instructions: this.systemInstruction,
      ...(this.neverThink ? { reasoning: { effort: 'off' } } : {}),
      output_modalities: ['audio'],
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 16000 },
          transcription: { model: 'higgs-stt-3.1', language: 'zh' },
          noise_reduction: { type: 'near_field' },
          turn_detection: {
            type: 'server_vad',
            threshold: this.vadThreshold,
            prefix_padding_ms: 300,
            silence_duration_ms: this.silenceMs,
            // 短于 0.2 秒的声音（碰一下麦克风、敲键盘）不算说话。
            min_speech_duration: 0.2,
          },
        },
        output,
      },
      tools: this.tools.map((tool) => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: toJsonSchema(tool.parameters),
        timeout_sec: 30,
      })),
      tool_choice: 'auto',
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
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await this.openOnce();
        } catch (err) {
          const retryable = err.kind === 'voice' || err.kind === 'rate';
          if (!retryable || attempt >= RETRY_DELAYS_MS.length) throw err;
          // 指定的音色校验失败时，改用服务端默认音色再试。
          if (err.kind === 'voice' && this.voice) this.voice = '';
          this.emit('retry', err.message);
          await sleep(RETRY_DELAYS_MS[attempt]);
          this.state = 'connecting';
        }
      }
    } catch (err) {
      this.state = 'error';
      this.connecting = null;
      throw err;
    }
  }

  async openOnce() {
    this.connectError = null;
    let ws;
    let route;
    try {
      ({ ws, route } = await connectSocket(`${HIGGS_HOST}?model=${encodeURIComponent(this.model)}`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        label: ' Boson Higgs Realtime',
        describe: (err) => this.describeClose(err),
        onOpen: (socket) => socket.send(JSON.stringify({ type: 'session.update', session: this.sessionConfig() })),
        onMessage: (socket, message) => {
          this.handle(message);
          // Boson 在接受第一条 session.update 后才发 session.created（之后的更新回 session.updated），
          // 所以收到它就说明配置（音色、工具声明等）已经通过；配置有误时会先收到 error。
          return message.type === 'session.created' || message.type === 'session.updated' || Boolean(this.connectError);
        },
      }));
    } catch (err) {
      if (err.closeCode === 3000) err.kind = 'auth';
      else if (err.closeCode === 4429) err.kind = 'quota';
      throw err;
    }
    if (this.connectError) {
      const { message, kind, fatal } = this.connectError;
      this.connectError = null;
      ws.terminate();
      throw Object.assign(new Error(message), { kind, fatal });
    }
    this.ws = ws;
    this.route = route;
    this.state = 'open';
    this.wasOpen = true;
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      try {
        this.handle(JSON.parse(data.toString()));
      } catch {
        // 忽略无法解析的消息
      }
    });
    ws.on('error', (err) => this.emit('socketError', err));
    ws.on('close', (code, reason) => {
      this.state = 'closed';
      this.emit('close', { code, reason: String(reason || '').slice(0, 1200), hint: CLOSE_HINTS[code] || '' });
    });
    this.emit('open');
    return this;
  }

  describeClose(err) {
    if (err.closeCode === 3000) {
      return `${err.message}。Boson 不认程序发出的密钥（${maskKey(this.apiKey)}）：请到 ${KEY_PAGE} 确认这把密钥还在、没有被删除，或新建一把，完整复制后在“设置”里重新填写，再点“检测密钥”`;
    }
    const hint = CLOSE_HINTS[err.closeCode];
    return hint ? `${err.message}。${hint}` : err.message;
  }

  // reply：是哪一条回复里的。同一条回复里的几个调用是陆续到的。
  emitToolCall(callId, name, args, reply) {
    if (!callId || this.seenCalls.has(callId)) return;
    this.seenCalls.add(callId);
    // 又来了一个工具：等它也做完，再请模型继续。
    this.lastCallAt = Date.now();
    this.replyWanted = null;
    this.emit('toolCall', [{ id: callId, name: name || this.callNames.get(callId) || '', args: parseArguments(args), reply }]);
  }

  // 回复被打断时，里面的工具调用不会执行，但必须给模型一个交代。
  // 否则它会以为这一步还在运行，之后一直说“稍等，还在读页面”。
  refuseToolCall(callId) {
    if (!callId || this.seenCalls.has(callId)) return;
    this.seenCalls.add(callId);
    this.sendToolResponses([{ id: callId, response: { ok: false, cancelled: true, error: '这一步被打断了，没有执行。仍然需要的话请重新调用' } }], { reply: false });
  }

  handle(message) {
    if (!QUIET_EVENTS.test(message.type || '')) {
      const { status, status_details: why } = message.type === 'response.done' ? message.response || {} : {};
      // 编号只留最后 4 位，查日志时看得出是不是同一条回复。
      const which = message.response?.id ? ` ${String(message.response.id).slice(-4)}` : '';
      const detail = message.type === 'error' ? ` ${JSON.stringify(message.error)}` : status ? ` ${status}${why ? ` ${JSON.stringify(why)}` : ''}` : '';
      console.log(`[Higgs] ${message.type}${which}${detail}`);
    }
    // 这条回复还在往外出内容（包括正在写工具参数），说明没有卡住。
    if (message.response_id && !this.dropped.has(message.response_id)) this.emit('progress');
    switch (message.type) {
      case 'response.output_audio.delta': {
        if (!message.delta || this.dropped.has(message.response_id)) break;
        const audio = Buffer.from(message.delta, 'base64');
        if (this.item.id !== message.item_id) this.item = { id: message.item_id, index: message.content_index || 0, ms: 0 };
        this.item.ms += audio.length / OUTPUT_BYTES_PER_MS;
        this.emit('audio', audio);
        break;
      }
      case 'response.output_audio_transcript.delta':
        if (message.delta && !this.dropped.has(message.response_id)) this.emit('outputTranscription', message.delta);
        break;
      case 'conversation.item.input_audio_transcription.completed':
        this.emit('inputTranscription', { text: String(message.transcript || ''), final: true });
        break;
      case 'input_audio_buffer.speech_started':
        this.userSpeaking = true;
        // 用户一开口，服务端就取消正在生成的回复；路上还没到的内容也不能再播。
        if (this.responseId) {
          this.dropped.add(this.responseId);
          this.overtaken = this.responseId;
        }
        this.replyWanted = null;
        this.emit('vad', 'start');
        break;
      case 'input_audio_buffer.speech_stopped':
        this.userSpeaking = false;
        this.emit('vad', 'stop');
        break;
      case 'response.created':
        this.responseId = message.response?.id || null;
        // 用户停顿一下又接着说时，服务端有时不结束上一条，直接重新开始（真实日志里 3 次，之后都卡了 10 秒）。
        // 上一条既然没有单独结束，后面来的内容就都是新的，不能再丢。
        this.dropped.delete(this.responseId);
        this.dropped.delete(this.overtaken);
        this.overtaken = null;
        this.askedQuick = false;
        this.emit('responding', this.responseId);
        break;
      case 'response.output_item.added':
        if (message.item?.type === 'function_call') this.callNames.set(message.item.call_id, message.item.name);
        break;
      case 'response.function_call_arguments.done':
        // 参数一完整就开始执行，比等整条回复结束更快。
        if (this.dropped.has(message.response_id)) this.refuseToolCall(message.call_id);
        else this.emitToolCall(message.call_id, message.name, message.arguments, message.response_id);
        break;
      case 'response.function_call.cancel':
        this.emit('toolCallCancellation', [message.call_id]);
        break;
      case 'response.done': {
        const { id, status, status_details: details, output, usage } = message.response || {};
        // 记下上下文用了多少，方便判断“没反应”是不是因为内容太多。
        if (usage?.input_tokens) {
          const cached = usage.input_token_details?.cached_tokens;
          console.log(`[Higgs] 上下文 ${usage.input_tokens} tokens${cached === undefined ? '' : `（缓存 ${cached}）`}，输出 ${usage.output_tokens || 0}`);
          this.emit('usage', { input: usage.input_tokens, output: usage.output_tokens || 0 });
        }
        const dropped = this.dropped.delete(id);
        if (this.overtaken === id) this.overtaken = null;
        const cancelled = dropped || status === 'cancelled';
        // 用户没开口、这边也没叫停，服务端却自己取消了：它不会再接着做，要由这边重新请求。
        const lost = cancelled && !dropped && this.responseId === id;
        if (this.responseId === id) this.responseId = null;
        // 文档以 response.done 里的 function_call 为准；前面漏掉的调用在这里补上。服务端自己执行的（executor 为 server）不用管。
        for (const item of output || []) {
          if (item.type !== 'function_call' || item.executor === 'server') continue;
          if (cancelled) this.refuseToolCall(item.call_id);
          else this.emitToolCall(item.call_id, item.name, item.arguments, id);
        }
        if (status === 'failed' && !cancelled) {
          const detail = details?.error;
          // 被限流的回复按文档建议稍等后重新发起一次。
          if (detail?.code === 'rate_limit_exceeded' && !this.rateRetried) {
            this.rateRetried = true;
            setTimeout(() => this.requestReply(), 1500);
            break;
          }
          this.reportError(detail || null);
        } else {
          this.rateRetried = false;
        }
        const asked = Boolean(this.replyWanted) && (!cancelled || lost);
        if (asked) this.requestReply(this.replyWanted);
        else this.replyWanted = null;
        this.emit('turnComplete', { cancelled, lost, asked, failed: status === 'failed' });
        break;
      }
      case 'error':
        this.reportError(message.error);
        break;
      case 'conversation.context.summarized':
        console.log(`[Higgs] 上下文快满了，服务端已自动压缩：${message.token_count_before} → ${message.token_count_after} tokens`);
        break;
      case 'session.idle_timeout':
      case 'session.max_duration_reached':
        this.emit('goAway');
        break;
      default:
        break;
    }
  }

  // 工具结果超过模型一次能看的长度时，服务端会丢掉它。缩短一半重发，否则模型会对着空白回答。
  resendShorter() {
    const last = this.lastOutput;
    this.lastOutput = null;
    // 一次做了几步时，页面内容在其中某一步的结果里，缩短最长的那一份。
    const [longest] = [last?.response, ...(last?.response?.steps || [])].filter((item) => item?.page).sort((a, b) => b.page.length - a.page.length);
    if (!longest || longest.page.length < 1000) return false;
    const page = `${longest.page.slice(0, longest.page.length / 2)}\n...(内容过长，后面的已省略)`;
    console.log(`[Higgs] 页面内容太长被退回，缩短到 ${page.length} 字重发`);
    const shorter = (item) => (item === longest ? { ...item, page } : item);
    const { steps } = last.response;
    this.sendToolResponses([{ id: last.id, response: { ...shorter(last.response), ...(steps ? { steps: steps.map(shorter) } : {}) } }]);
    return true;
  }

  reportError(error) {
    if (error?.code === 'item_too_large' && this.resendShorter()) return;
    if (error?.type === 'invalid_request_error' && this.askedQuick && !IGNORED_ERROR_CODES.has(error.code)) {
      // 服务端不接受“这次不思考”：以后都不带这个要求，并把这次回复补上。
      this.canThink = false;
      this.askedQuick = false;
      this.requestReply();
      return;
    }
    if (!error || IGNORED_ERROR_CODES.has(error.code)) return;
    const explained = explain(error, this.voice);
    if (this.state === 'connecting') this.connectError = explained;
    else this.emit('serverError', explained.message, explained);
  }

  send(message) {
    if (!this.isOpen) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  sendAudio(pcm16Buffer) {
    return this.send({ type: 'input_audio_buffer.append', audio: pcm16Buffer.toString('base64') });
  }

  // 请模型接着回复。用户正在说话时服务端会拒绝，而且说完后本来就会自动回复，所以不用发。
  // 模型上一条回复还没说完时先记着，等它结束再发，保证一次请求对应一条新回复。
  // now：剩下的只是旁白，不用等它结束。
  requestReply({ instructions = '', think = true, now = false } = {}) {
    if (this.userSpeaking) return false;
    if (this.responseId && !this.dropped.has(this.responseId)) {
      this.replyWanted = { instructions, think };
      if (now) this.cutSoon();
      return true;
    }
    this.replyWanted = null;
    const response = {};
    if (instructions) response.instructions = instructions;
    this.askedQuick = !think && this.canThink && !this.neverThink;
    if (this.askedQuick) response.reasoning = { effort: 'off' };
    const sent = this.send(Object.keys(response).length ? { type: 'response.create', response } : { type: 'response.create' });
    if (sent) console.log(`[Higgs] 请模型回复${this.askedQuick ? '（不思考）' : ''}`);
    return sent;
  }

  // 工具都做完了，模型还在念旁白：停掉它，直接请它做下一步。等它念完，每一步要多花 3 秒左右。
  cutSoon() {
    clearTimeout(this.cutTimer);
    this.cutTimer = setTimeout(() => {
      const wanted = this.replyWanted;
      if (!wanted || !this.responseId || this.dropped.has(this.responseId) || this.userSpeaking) return;
      this.cancel();
      if (this.requestReply(wanted)) this.emit('cut');
    }, Math.max(0, this.lastCallAt + MORE_CALLS_MS - Date.now()));
  }

  // 放弃现在这次回复，马上重新来一次。
  restart(options) {
    this.cancel();
    return this.requestReply(options);
  }

  sendText(text) {
    const sent = this.send({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    });
    if (sent) this.requestReply();
    return sent;
  }

  // reply 为 false 时只把结果记进对话，不让模型接着做（例如这一步已经被用户打断）。
  // now 为 false：这条回复已经播出声了，等它说完再接着做。
  sendToolResponses(responses, { reply = true, think = true, now = true } = {}) {
    for (const { id, response, image } of responses) {
      this.lastOutput = { id, response };
      this.send({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: id, output: JSON.stringify(response) },
      });
      if (image) {
        this.send({
          type: 'conversation.item.create',
          item: { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: image }, { type: 'input_text', text: '（这是刚才那次截图的画面，不是用户发的话）' }] },
        });
      }
    }
    return reply ? this.requestReply({ think, now }) : false;
  }

  // 停掉正在生成的回复，已经在路上的内容也丢弃。
  cancel() {
    this.replyWanted = null;
    if (!this.responseId) return false;
    this.dropped.add(this.responseId);
    if (this.overtaken === this.responseId) this.overtaken = null;
    return this.send({ type: 'response.cancel', response_id: this.responseId });
  }

  // 本机提前停止播放时，告诉服务端用户实际听到了哪里，免得它以为整段话都说完了。
  truncate(unplayedMs) {
    const { id, index, ms } = this.item;
    if (!id) return;
    this.item = { id: null, index: 0, ms: 0 };
    this.send({ type: 'conversation.item.truncate', item_id: id, content_index: index, audio_end_ms: Math.max(0, Math.round(ms - unplayedMs)) });
  }

  // 关麦克风时如果正说到一半，补一小段静音，让服务端知道已经说完。
  // 否则它会一直认为用户还在说话，之后所有回复都会被拒绝，任务也就永远不会结束。
  finishSpeech() {
    if (!this.userSpeaking) return;
    const chunk = Buffer.alloc(100 * INPUT_BYTES_PER_MS);
    for (let ms = 0; ms < this.silenceMs + 500; ms += 100) this.sendAudio(chunk);
  }

  end() {
    const socket = this.ws;
    this.ws = null;
    this.state = 'idle';
    this.connecting = null;
    this.userSpeaking = false;
    this.responseId = null;
    this.replyWanted = null;
    this.overtaken = null;
    clearTimeout(this.cutTimer);
    if (socket && socket.readyState < 2) socket.close(1000, 'client closed');
  }
}

module.exports = { HiggsSession, explain, toJsonSchema, KEY_PAGE };
