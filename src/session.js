'use strict';

// 一个界面连接对应一个 ClientSession：转发声音、执行工具，并决定一次任务什么时候开始、被打断、结束。
//
// 三条规则：
// 1. 没有用户的输入就没有任务。模型没人问就自己开口的内容，一律取消。
// 2. 新的输入（说话或打字）立刻打断旧任务：停止播放，还没执行的步骤不再执行。
// 3. 每个任务都一定会结束，并告诉界面结束的原因。

const { saveTalk } = require('./talklog');
const { LiveSession } = require('./gemini');
const { HiggsSession } = require('./higgs');
const { Handover } = require('./handover');
const settings = require('./settings');
const { SYSTEM_PROMPT } = require('./tools');
const { unwrap } = require('./actions');
const { stepsOf } = require('./steps');
const { maskNumbers, maskSpoken } = require('./spoken');

// 任务不限步数，只拦原地打转：连续这么多步的操作和结果都和之前一模一样，先提醒模型换个办法，还不行就停下。
const LOOP_HINT_STEPS = 4;
const LOOP_PAUSE_STEPS = 12;
// 暂停以后模型还接着操作，退回这么多次就直接停下，由界面来问。
const PAUSED_CALLS = 3;
const SPEECH_RMS = 600;
// 连接失败后的等待时间：5 秒起，每多失败一次翻倍，最长 60 秒。
const RECONNECT_COOLDOWN = 5000;
const MAX_COOLDOWN = 60000;
// 会话建立后这么短时间内就被服务端关掉，也算一次失败，避免反复重连。
const SHORT_SESSION_MS = 10000;
// 本地已经听到用户在说话，这么久之后服务端还没检测到，就提示用户。
const SERVER_HEAR_TIMEOUT_MS = 3000;
const LOCAL_QUIET_MS = 1200;
// 说完后最多等这么久的识别文字，用来判断是真的在说话还是噪音。等不到就当作真的，免得漏掉指令。
const DECIDE_TIMEOUT_MS = Number(process.env.DECIDE_TIMEOUT_MS) || 1500;
// 任务进行中这么久没有任何动静，就结束它。
const STALL_MS = Number(process.env.STALL_MS) || 20000;
// Gemini 低、中、高思考档会安静地想很久，不能当成卡住。
const DEEP_STALL_MS = STALL_MS * 3;
// 说得够长的一句话基本不会是噪音：识别文字没到也先回应，不用等满。
const LONG_SPEECH_MS = 1000;
const LONG_DECIDE_MS = Math.min(300, DECIDE_TIMEOUT_MS);
// 说完后这么短时间内又开口，而且还没开始动手，算同一句话（念账号、地址时常有停顿）。
const CONTINUE_MS = 1500;
// 该模型回复了，这么久还没开始，就再请它一次。
const REPLY_LATE_MS = Number(process.env.REPLY_LATE_MS) || 3000;
// 回复开始后这么久没有新内容，就当它卡住了。思考时会安静一阵，所以要比上面宽松。
const HANG_MS = Number(process.env.HANG_MS) || 10000;
// 服务端自己取消了回复：稍等一下，看它会不会马上重来。
const LOST_MS = Math.min(1000, REPLY_LATE_MS);
// 补请求最多这么多次，还没有动静就重新连接。
const MAX_RETRIES = 2;
// 模型没有回应、或只说要做却没动手时，每个任务最多催几次。
const MAX_NUDGES = 2;
const NUDGE = '\n- 刚才你说了要继续，或者没有任何回应，但没有调用工具。现在不要再说“稍等”或“正在处理”：还需要操作就直接调用工具，已经有结果就直接把结果告诉用户，做不到就说明原因。';

// Gemini 没有“再请它回复一次”的指令，只能发一句话过去，要写明不是用户说的。
const HINT = `（程序的提示，不是用户说的）${NUDGE.replace(/^\n- /, '')}`;
// 用户刚叫停或改主意，就不催模型。
const HOLD_ON = /停|别|不用|不要|取消|算了|等一?下|等等/;

const MAX_SAID = 6;
// 一条回复里只要有操作，它说的话就是旁白。操作在开口之后才到，先攒这么久再决定播不播。
// Gemini 说完一轮之后，也等这么久没有新的操作，才算做完。时长是用户定的。
const HOLD_MS = Number(process.env.HOLD_MS) || 1500;
// 上下文到这么多 tokens 就交接一次。比压缩线（10 万）早 2 万，又比压缩后留下的（4 万）少，交接一定留得住。
const HANDOVER_TOKENS = 80000;
const OUTPUT_BYTES_PER_MS = 48; // 24kHz 单声道 PCM16
// 结果播完这么久没有新的需求，就算会话停了，把运行记录写成文件。时长是用户定的。
const IDLE_MS = Number(process.env.IDLE_MS) || 3000;

const baseName = (file) => String(file || '').split(/[\\/]/).pop();
// 结果里有这些，说明读到了新内容，接下来值得想一想。
const READ_FIELDS = ['page', 'tabs', 'options'];
const DIRECTIONS = { up: '向上', down: '向下', left: '向左', right: '向右', top: '到顶', bottom: '到底' };

function shortUrl(url) {
  return String(url || '').replace(/^[a-z]+:\/\/(www\.)?/i, '').replace(/\/$/, '').slice(0, 60);
}

// 界面上每一步的说明。执行前只有参数，执行后可以补上网页标题等结果。
function describe(name, args = {}, label = '', result = null) {
  if (result?.stale) return '页面变了，换新的位置重试';
  if (/occluded/.test(result?.error || '')) return '被挡住了';
  if (result?.ok === false) return result.error;
  if (result?.usage) return '先看用法';
  switch (name) {
    case 'tab': {
      const what = result?.title || args.which || '';
      if (args.action === 'switch') return `切换到${what ? `：${what}` : ''}`;
      if (args.action === 'close') return `关闭${what ? `：${what}` : '当前这一页'}`;
      return '查看有哪些';
    }
    case 'open_page': {
      const what = result?.title || (args.url ? shortUrl(args.url) : args.search ? `搜索“${args.search}”` : '');
      return args.new_tab ? `新标签页${what ? `：${what}` : ''}` : what;
    }
    case 'find':
      return [args.words ?? [], args.role ?? []].flat().join('、');
    case 'read_page':
      if (args.refs?.length) return `全文${result?.slice ? `，${result.slice}` : ''}`;
      return `${args.part > 1 ? `第 ${args.part} 片 ` : ''}${result ? result.title || shortUrl(result.url) : ''}`.trim();
    case 'click':
    case 'input_click':
    case 'input_move':
      return label;
    case 'input_select':
      return `${label ? `${label}：` : ''}${[args.values].flat().join('、')}`;
    case 'input_drag':
      return label;
    case 'type_text':
      return `“${String(args.text ?? '').slice(0, 40)}”`;
    case 'press_key':
      return String(args.key || '');
    case 'scroll_page':
      return args.to ? `到${label || '指定位置'}` : DIRECTIONS[args.direction] || '';
    case 'page_go':
      return args.direction === 'back' ? '后退' : '前进';
    case 'page_handle_dialog':
      return args.accept === false ? '取消' : '确定';
    case 'page_screenshot':
      return baseName(result?.path);
    case 'file_handle_chooser':
      return [args.files || []].flat().map(baseName).join('、');
    case 'download_start':
      return baseName(result?.path || args.path || args.url);
    case 'dom_get_img':
      return result ? `${result.saved.length} 张` : '';
    case 'download_list':
      return result ? `${result.downloads.length} 个` : '';
    default:
      return '';
  }
}

// 噪音常被识别成空白、单个语气词，或字幕网站的套话。它刚问过问题时，“嗯”是有意义的回答，不算噪音。
function isNoise(text, lastReply = '') {
  const plain = String(text || '').replace(/[\s\p{P}\p{S}]/gu, '');
  if (!plain) return true;
  if (/^(?:感?谢谢?(?:观看|收看)|请不吝点赞|字幕(?:由|制作|志愿者|提供))/.test(plain)) return true;
  const asked = /[?？]\s*$|[吗呢吧]\s*[。.]?\s*$/.test(lastReply);
  return !asked && /^(?:[嗯啊呃额哦噢喔唔哎诶欸哈呵嘿呀]+|u[hm]+|h+m+|ah+|oh+)$/i.test(plain);
}

// 模型只是说“我重新搜一下”“稍等”，没有真的去做，也没有给出结果。逐个分句判断；长的、带冒号的多半已经在说结果。
function isPromise(text) {
  const plain = String(text || '').trim();
  if (!plain || plain.length > 60 || /[:：]|[?？]$/.test(plain)) return false;
  const last = plain.split(/[。！!；;\n]/).filter((part) => part.trim()).at(-1) || '';
  return last.split(/[，,]/).some((part) => {
    const clause = part.trim().replace(/^(?:嗯+|好的?|那)\s*/, '');
    if (/[了没不]|无法|可以|能|已经|如果|需要/.test(clause)) return false;
    return /稍等|等一下|等我|^(?:我)?(?:马上|这就)|^(?:我|页面|网页)?(?:还|正)在/.test(clause)
      || /^(?:我|再|先|现在)(?:先|再|来|去|就|会|帮你|给你|重新|继续|接着|现在){0,4}[^，。]{0,8}(?:一下|看看|搜|读|查|找|打开|点开|点击|列出|整理|浏览|翻)/.test(clause);
  });
}

// Gemini 停下来时，最后一句是不是还没说完、或者说了接着要做。
function isUnfinished(text) {
  const plain = String(text || '').trim();
  // “如果你需要，我去看看”是在问用户，不是没做完。
  if (!plain || plain.length > 60 || /[:：?？]|如果|需要的话/.test(plain)) return false;
  if (isPromise(plain)) return true;
  if (/(?:…|\.{3}|。{2,})$/.test(plain)) return true;
  const last = plain.split(/[。！!；;\n]/).filter((part) => part.trim()).at(-1) || '';
  return last.split(/[，,]/).some((part) => /^(?:我)?(?:接下来|继续|接着|正[为帮给])/.test(part.trim()) && !/可以|需要|请|告诉我/.test(part));
}

// 用户把同一句话又说了一遍。识别出来的字会有出入，大部分相同就算。
function isRepeat(before, text) {
  const [a, b] = [before, text].map((x) => String(x || '').replace(/[\s，。！？、,.!?]/g, ''));
  if (Math.min(a.length, b.length) < 4) return false;
  const known = new Set(a);
  return [...b].filter((char) => known.has(char)).length / Math.max(a.length, b.length) >= 0.7;
}

// 写进日志的参数：输入和保存的内容只记字数。
function brief(args = {}) {
  return JSON.stringify(args, (key, value) => ((key === 'text' || key === 'content') && typeof value === 'string' ? `${[...value].length} 个字` : value));
}

class ClientSession {
  constructor(socket, ctx) {
    this.socket = socket;
    this.ctx = ctx;
    this.live = null;
    this.micOn = false;
    this.failedAt = 0;
    this.failures = 0;
    this.blocked = '';
    this.pendingLive = null;
    this.localSpeechAt = 0;
    this.lastLocalSpeechAt = 0;
    this.serverHeardAt = 0;
    this.hearTimer = null;
    this.hearWarnedAt = 0;
    // 设置变更或界面断开时加一，让还在进行中的旧连接作废。
    this.generation = 0;

    // 正在进行的任务：{ source, steps, lastSpeechAt, firstOutputAt }，没有任务时是 null。
    this.task = null;
    this.taskCount = 0;
    // 每来一次新的输入加一。工具调用记着自己属于哪一次，旧的就不再执行。
    this.epoch = 0;
    this.thinkNext = false;
    // 原地打转而暂停的时刻，0 表示没有暂停；暂停后退回了几次操作。
    this.pausedAt = 0;
    this.pausedCalls = 0;
    // 还没做完的工具调用：id → { call, steps, batch, epoch, running, valid }。steps 是要做的每一步，普通调用只有一步。
    this.calls = new Map();
    // 哪一条回复里有一步没做成。
    this.failedBatch = null;
    this.queue = Promise.resolve();
    this.responding = false;
    this.expecting = false;
    this.speaking = false;
    // 用户开口后、还没确定是不是真的在说话：{ previous, outbox, timer, done, resolve }。这期间模型的输出先存着。
    this.deciding = null;
    this.lastReply = '';
    // 用户最近说过的几句话，核对号码用。
    this.said = [];
    this.replyText = '';
    // 这条回复说的话：held 还没决定播不播，voiced 已经开始播，narrating 是旁白、不播。
    this.held = [];
    this.holdTimer = null;
    this.voiced = false;
    this.narrating = false;
    // 放出去的声音大概播到什么时候。
    this.playingUntil = 0;
    // 只用于 Gemini：这一轮说完了，正在等有没有新的操作。
    this.doneTimer = null;
    this.doneAt = 0;
    this.lastEnd = '';
    this.quietTimer = null;
    this.idleTimer = null;
    this.handover = new Handover();
    this.freshContext();
    this.send({ type: 'hello', ...settings.publicView(this.ctx.settings()) });
  }

  // 运行日志和对话日志都记一份。
  log(text) {
    console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${text}`);
    saveTalk(text);
  }

  // 把模型说的话记下来。被打断的也要记，不然查问题时不知道它当时说了什么。
  logReply(ending = '') {
    const text = this.replyText.trim();
    this.replyText = '';
    if (text && !this.narrating) {
      this.handover.replied(this.taskCount, text);
      this.ctx.runs?.model(text, { before: this.said.map(({ text: said }) => said).join(' '), cut: Boolean(ending) });
    }
    if (text) this.log(`模型：${maskSpoken(text, this.said.map(({ text: said }) => said).join(' '))}${this.narrating ? '（旁白，没有播）' : ending}`);
  }

  send(payload) {
    if (this.socket.readyState !== 1) return;
    if (Buffer.isBuffer(payload)) this.socket.send(payload, { binary: true });
    else this.socket.send(JSON.stringify(payload));
  }

  // 模型产生的内容走这里：还没确定用户是不是真的在说话时，先不给界面。
  output(payload) {
    if (this.deciding) this.deciding.outbox.push(payload);
    else this.send(payload);
  }

  // 模型说的话（声音和文字）走这里。
  speak(payload) {
    this.touch();
    if (this.narrating) return;
    if (this.voiced) {
      this.play(payload);
      return;
    }
    this.held.push(payload);
    if (!this.holdTimer) this.holdTimer = setTimeout(() => this.release(), HOLD_MS);
  }

  play(payload) {
    if (Buffer.isBuffer(payload)) this.playingUntil = Math.max(Date.now(), this.playingUntil) + payload.length / OUTPUT_BYTES_PER_MS;
    this.output(payload);
  }

  // 不是旁白：把攒着的放出去，后面的直接播。
  release() {
    clearTimeout(this.holdTimer);
    this.holdTimer = null;
    const { held } = this;
    this.held = [];
    if (!held.length) return;
    this.voiced = true;
    for (const payload of held) this.play(payload);
    this.noteFirstOutput();
  }

  // 丢掉还没播的。narrating 为 true 时，这条回复剩下的也不播。
  hush(narrating = false) {
    clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this.held = [];
    this.voiced = false;
    this.narrating = narrating;
  }

  // ---------- 任务的开始和结束 ----------

  startTask(source, lastSpeechAt = Date.now()) {
    clearTimeout(this.idleTimer);
    this.taskCount += 1;
    this.task = { id: this.taskCount, source, lastSpeechAt, startedAt: lastSpeechAt, said: '', steps: 0, tokensIn: 0, tokensOut: 0, toolMs: 0, firstOutputAt: 0, nudges: 0, retries: 0, reconnected: false, promise: '', seen: new Set(), repeats: 0 };
    this.answered = true;
    this.send({ type: 'task', state: 'start', id: this.task.id, source });
    this.touch();
  }

  // reason：done 完成 / interrupted 被新指令打断 / stopped 用户点了停止 / paused 原地打转，暂停下来问用户 / loop 暂停后模型还在操作，直接停下 / stalled 没有动静 / disconnected 断开
  // silent 一直没有回应 / unfinished 说了要做却没动手
  endTask(reason, at = Date.now()) {
    clearTimeout(this.quietTimer);
    this.stayOpen();
    if (!this.task) return;
    this.lastEnd = reason;
    this.logReply(reason === 'stopped' ? '…（按了停止）' : '…（没说完）');
    const { id, steps, lastSpeechAt, toolMs, tokensIn, tokensOut } = this.task;
    this.handover.ended(id, reason);
    this.ctx.runs?.ended(reason);
    this.task = null;
    this.watchIdle();
    const totalMs = Math.max(0, at - lastSpeechAt);
    // 网页操作之外的时间都是在等模型：一眼就能看出慢在哪边。
    const modelMs = Math.max(0, totalMs - toolMs);
    this.log(`任务结束：${reason}，${steps} 步，用时 ${totalMs}ms（等模型 ${modelMs}ms，操作网页 ${toolMs}ms）${tokensIn ? `，token 输入 ${tokensIn}、输出 ${tokensOut}` : ''}`);
    this.send({ type: 'task', state: 'end', id, reason, steps, totalMs, toolMs, modelMs });
  }

  // ---------- 会话停下来以后，写运行记录 ----------

  // 从声音播完算起，3 秒内没有新的需求就写。
  watchIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.task || this.deciding || this.speaking || this.calls.size) return;
      if (this.playingUntil + IDLE_MS > Date.now() + 50) this.watchIdle();
      else this.saveRun();
    }, Math.max(0, this.playingUntil - Date.now()) + IDLE_MS);
  }

  saveRun(options) {
    const saved = this.ctx.runs?.save(options);
    if (saved) this.log(`运行记录已保存：${saved.folder}，新增 ${saved.lines} 条`);
  }

  // ---------- 对话太长时的交接（Gemini） ----------

  freshContext() {
    this.contextTokens = 0;
    this.handed = false;
    this.owesHandover = false;
  }

  onContext(tokens, { estimated = false } = {}) {
    const before = this.contextTokens;
    this.contextTokens = tokens;
    if (tokens < before * 0.7) {
      // 服务端刚删掉了较早的内容。一次读得太多，会来不及提前交接，就在下一步补上。
      this.log(`对话${estimated ? '估计' : ''}压缩了：${before} → ${tokens} tokens，${this.handed ? '之前已经交接' : '还没有交接，下一步补上'}`);
      this.owesHandover = !this.handed;
      this.handed = false;
    } else if (tokens >= HANDOVER_TOKENS && !this.handed) this.owesHandover = true;
  }

  // 跟着这一步的结果一起给，不打断模型，也不多请求一次。
  async handOver() {
    this.owesHandover = false;
    this.handed = true;
    const page = await this.ctx.toolRunner.snapshot?.().catch(() => null);
    const text = this.handover.render(page);
    this.log(`对话有 ${this.contextTokens} tokens，已交接：${this.handover.turns.length} 段话，页面 ${page?.count || 0} 行，共 ${text.length} 字`);
    return text;
  }

  maybeFinish() {
    // Gemini 另有判断，见 onRoundOver。
    if (!this.live?.hasVad) return;
    if (!this.task || this.deciding || this.responding || this.expecting || this.calls.size) return;
    if (this.pausedAt) {
      this.endTask('paused');
      return;
    }
    const silent = !this.answered;
    const unfinished = !silent && this.promised;
    if ((silent || unfinished) && this.nudge(silent ? '没有任何回应' : '只说要做，没有动手')) return;
    this.endTask(silent ? 'silent' : unfinished ? 'unfinished' : 'done');
  }

  // Gemini 每调用一次工具就结束一轮，拿到结果再开始下一轮，所以一轮结束不等于做完。
  // 等一会儿：有新的操作就接着做，没有才算完成。刚交了结果、还没有下文时（expecting）也不算。
  // final 表示它标明了全部做完：不用等，马上播。
  onRoundOver(final = false) {
    this.stayOpen();
    this.doneAt = Date.now();
    const over = () => this.task && !this.expecting && !this.calls.size;
    if (final && over()) {
      if (this.pressOn()) return;
      this.release();
    }
    this.doneTimer = setTimeout(() => {
      this.doneTimer = null;
      if (!over() || this.pressOn()) return;
      this.release();
      const unfinished = this.stoppedShort();
      if (this.replyText) this.lastReply = this.replyText;
      this.logReply();
      this.hush();
      this.endTask(this.pausedAt ? 'paused' : unfinished ? 'unfinished' : 'done', this.doneAt);
    }, HOLD_MS);
  }

  // Gemini 停下来了，最后说的却是要接着做。用户刚叫停的不算。
  stoppedShort() {
    return isUnfinished(this.replyText || this.task.promise) && !HOLD_ON.test(this.said.at(-1)?.text || '');
  }

  // 说了要接着做却停下，就请它继续。用户正在说话时不催：他说完模型自然会回应。
  pressOn() {
    if (this.pausedAt || !this.stoppedShort() || Date.now() - this.lastLocalSpeechAt < LOCAL_QUIET_MS) return false;
    if (!this.nudge('说要继续，却停下了')) return false;
    if (!this.voiced) this.hush(true);
    this.logReply();
    this.hush();
    this.task.promise = '';
    return true;
  }

  stayOpen() {
    clearTimeout(this.doneTimer);
    this.doneTimer = null;
  }

  // 催模型继续。返回 false 表示催不了（次数用完，或者没发出去）。
  nudge(why, extra = NUDGE) {
    if (!this.live || this.task.nudges >= MAX_NUDGES) return false;
    if (!(this.live.hasVad ? this.live.requestReply({ instructions: SYSTEM_PROMPT + extra }) : this.live.sendText(HINT))) return false;
    this.task.nudges += 1;
    this.expecting = true;
    this.log(`模型${why}，再请它继续一次`);
    this.touch();
    return true;
  }

  // 有动静就重新计时。太久没有动静就去补救，补救不了才结束任务。
  touch(waitMs) {
    clearTimeout(this.quietTimer);
    if (!this.task) return;
    const usual = !this.live?.hasVad ? (this.live?.deep ? DEEP_STALL_MS : STALL_MS) : this.responding ? HANG_MS : this.expecting ? REPLY_LATE_MS : STALL_MS;
    this.quietTimer = setTimeout(() => {
      const busy = this.deciding || [...this.calls.values()].some((entry) => entry.running);
      if (busy) this.touch();
      else if (!this.recover()) this.halt('stalled');
    }, waitMs || usual);
  }

  // 该模型说话或动手了，却没有动静：先补请求；补了也没用，说明这个会话卡住了，换一个新的。
  recover() {
    if (!this.live?.hasVad || !(this.responding || this.expecting)) return false;
    const { task } = this;
    const hung = this.responding;
    if (task.retries < MAX_RETRIES) {
      task.retries += hung ? MAX_RETRIES : 1;
      this.log(hung ? '回复开始后一直没有下文，取消它，让模型不思考、直接做' : '模型迟迟没有开始回复，再请求一次');
      if (this.askAgain({ think: !hung })) return true;
    }
    return this.reconnect();
  }

  // 放弃现在这次回复，重新请求。状态要先改好再发，免得回应来得太快又被盖掉。
  askAgain(options) {
    this.responding = false;
    this.expecting = true;
    this.touch();
    return this.live.restart(options);
  }

  // 换一个新会话，把用户刚才那句话重新发一遍，不用他再说。已经动过手的任务不重发，免得重复操作。
  reconnect() {
    const { task } = this;
    if (task.reconnected || task.steps || !task.said) return false;
    task.reconnected = true;
    this.log('补请求也没有回应，重新连接，并重发这句话');
    this.send({ type: 'warning', message: '模型没有回应，正在重新连接，会把刚才这句话重新发给它，不用再说。' });
    this.responding = false;
    this.expecting = true;
    this.live.end();
    this.live = null;
    this.touch();
    this.ensureLive({ explicit: true }).then((live) => {
      if (this.task !== task) return;
      if (!live) {
        this.halt('stalled');
        return;
      }
      live.sendText(task.said);
      this.touch();
    });
    return true;
  }

  // 立刻停下所有事情。
  halt(reason) {
    this.epoch += 1;
    this.settle();
    // Gemini 只是一直没有下文时不用丢：它晚一点接着做，就接着显示。
    if (this.live?.hasVad || reason !== 'stalled') this.live?.cancel();
    this.dropCalls(() => true, '用户叫停了，没有执行');
    this.hush(this.narrating);
    this.responding = false;
    this.expecting = false;
    this.interrupt();
    this.endTask(reason);
  }

  // 界面马上停止播放。
  interrupt() {
    this.playingUntil = 0;
    this.send({ type: 'interrupt' });
  }

  // 作废还没执行的调用。模型那边也要有个交代，但不请它继续。正在执行的那一步停不下来，做完后只记结果。
  dropCalls(match, reason) {
    for (const [id, entry] of this.calls) {
      if (!entry.valid || !match(entry)) continue;
      entry.valid = false;
      if (entry.running) continue;
      this.calls.delete(id);
      this.skip(entry.steps);
      this.live?.sendToolResponses([{ id, name: entry.call.name, response: { ok: false, cancelled: true, error: reason } }], { reply: false, quiet: true });
    }
  }

  // 界面上标明这几步没有执行。
  skip(steps) {
    for (const step of steps) this.send({ type: 'tool', phase: 'end', id: step.id, name: unwrap(step).name, skipped: true });
  }

  // ---------- 用户开口：先停下，再判断是不是真的在说话 ----------

  onSpeechStart() {
    this.speaking = true;
    this.serverHeardAt = Date.now();
    this.speechStartedAt = Date.now();
    this.epoch += 1;
    // 服务端已经取消了正在生成的回复。
    this.hush(this.narrating);
    this.responding = false;
    this.expecting = false;
    if (this.deciding) {
      clearTimeout(this.deciding.timer);
      this.deciding.outbox = [];
    } else {
      // 上一句说完到这次开口隔了多久。
      this.resumedAfter = this.speechEndedAt ? this.speechStartedAt - this.speechEndedAt : Infinity;
      this.deciding = { previous: this.task, outbox: [], timer: null, heard: '' };
      this.deciding.done = new Promise((resolve) => {
        this.deciding.resolve = resolve;
      });
    }
    this.send({ type: 'vad', state: 'start' });
  }

  onSpeechStop() {
    this.speaking = false;
    // 说完后服务端会自动回复。
    this.expecting = true;
    this.lastSpeechMs = Date.now() - this.speechStartedAt - (this.live?.silenceMs || 0);
    this.speechEndedAt = Date.now();
    this.send({ type: 'vad', state: 'stop' });
    if (!this.deciding) return;
    clearTimeout(this.deciding.timer);
    this.deciding.timer = setTimeout(() => {
      const { heard } = this.deciding;
      this.decide(true, heard);
      if (this.task) this.task.unconfirmed = !heard;
    }, this.lastSpeechMs >= LONG_SPEECH_MS ? LONG_DECIDE_MS : DECIDE_TIMEOUT_MS);
  }

  onUserText(text, final) {
    if (this.live?.hasVad) {
      // 说了一秒以上、只是没识别出文字：模型自己听得到声音，不能当成噪音丢掉。
      const unread = !text.trim() && this.lastSpeechMs >= LONG_SPEECH_MS;
      const noise = !unread && isNoise(text, this.lastReply);
      if (this.deciding) {
        // 前一段的文字到了，用户却已经接着往下说：先记着，等他说完再一起处理。
        if (!noise) this.deciding.heard += text;
        if (this.speaking) return;
        this.decide(Boolean(this.deciding.heard) || !noise, this.deciding.heard);
      } else if (!noise) {
        if (this.task) this.task.unconfirmed = false;
        this.showSaid(text);
      } else if (this.task?.unconfirmed && !this.task.steps) {
        // 先当成指令回应了，识别文字晚一步才到，发现是噪音：还没动手就收回。
        this.logReply('（收回）');
        this.log(`忽略噪音“${text}”，收回刚才的回应`);
        this.halt('noise');
      }
      return;
    }
    this.resume();
    // 结果攒过才播，Gemini 以为早就播完了，不会再说“被打断”：用户一开口，这边自己停。
    if (this.playingUntil > Date.now()) this.interrupt();
    if (this.doneTimer) {
      const unheard = this.held.length > 0;
      this.logReply(unheard ? '…（用户开口了，没有播）' : '');
      this.hush();
      this.endTask(unheard ? 'interrupted' : 'done', this.doneAt);
    }
    if (!this.task) {
      this.startTask('voice', this.lastLocalSpeechAt || Date.now());
      this.expecting = true;
    }
    if (final) this.showSaid(text);
    else this.send({ type: 'transcript', role: 'user', text, final });
  }

  // 分几段说完的一句话，在界面上接成一句。
  showSaid(text) {
    if (!this.task || !text) return;
    this.task.said += text;
    this.handover.said(this.task.id, this.task.said);
    this.said = [...this.said.filter(({ id }) => id !== this.task.id), { id: this.task.id, text: this.task.said }].slice(-MAX_SAID);
    const before = `${this.lastReply || ''} ${this.said.at(-2)?.text || ''}`;
    this.log(`用户：${maskSpoken(this.task.said, before)}`);
    this.ctx.runs?.user(this.task.id, this.task.said, before);
    this.send({ type: 'transcript', role: 'user', text: this.task.said, final: true });
  }

  settle() {
    const current = this.deciding;
    if (!current) return null;
    clearTimeout(current.timer);
    this.deciding = null;
    current.resolve();
    return current;
  }

  decide(real, text = '') {
    const { previous, outbox } = this.settle();
    if (real) {
      this.resume();
      const again = previous && this.task === previous && !previous.steps && isRepeat(previous.said, text);
      this.dropCalls((entry) => entry.epoch < this.epoch, '用户说了新的话，这一步没有执行。如果新的要求仍然需要它，请重新调用');
      const goesOn = previous && this.task === previous && previous.source === 'voice' && !previous.steps && this.resumedAfter < CONTINUE_MS;
      if (goesOn) {
        this.log(`停顿 ${this.resumedAfter}ms 后接着说，算同一句话`);
        Object.assign(previous, { lastSpeechAt: this.speechEndedAt || Date.now(), firstOutputAt: 0, nudges: 0, retries: 0 });
        this.send({ type: 'idle' });
        this.touch();
      } else {
        if (previous && this.task === previous) this.endTask('interrupted');
        this.startTask('voice', this.speechEndedAt || Date.now());
      }
      this.showSaid(text);
      for (const payload of outbox) this.send(payload);
      // “开始回复”只说明服务端收到了，真的说话或动手才算响应。
      this.noteFirstOutput(outbox.some((payload) => payload.type !== 'responding'));
      // 等不及又说了一遍：这次别再从头想，直接做。
      if (again && !goesOn && !this.calls.size && this.live?.hasVad) {
        this.log('同一句话说了第二遍，这次不思考，直接做');
        this.askAgain({ think: false });
      }
    } else if (previous && this.task === previous) {
      // 误触发，但原来的任务还在做：服务端自动发起的这次回复会接着做下去。
      this.log(`忽略噪音“${text}”，继续原来的任务`);
      this.send({ type: 'idle' });
      for (const payload of outbox) this.send(payload);
      this.touch();
    } else {
      this.log(`忽略噪音“${text}”`);
      this.live?.cancel();
      this.dropCalls(() => true, '没有听到有效的指令，没有执行');
      this.responding = false;
      this.expecting = false;
      this.send({ type: 'idle', unclear: this.lastSpeechMs >= 400 });
      this.watchIdle();
    }
    this.maybeFinish();
  }

  // ---------- 模型的回复 ----------

  noteFirstOutput(happened = true) {
    this.touch();
    if (!happened || this.deciding || !this.task || this.task.firstOutputAt) return;
    this.task.firstOutputAt = Date.now();
    const firstResponseMs = Math.max(0, this.task.firstOutputAt - this.task.lastSpeechAt);
    this.log(`说完 ${firstResponseMs}ms 后模型开始响应`);
    this.send({ type: 'latency', firstResponseMs });
  }

  // 返回 false 表示这段输出没有对应的用户输入，应该丢弃。
  accept() {
    if (this.task || this.deciding) return true;
    if (this.live?.hasVad) return false;
    // Gemini 没有“开始说话”的信号，识别文字也可能比回复晚到。
    // 麦克风关着时，只接着做刚才那件事；用户点了停止就不再接。
    if (!this.micOn && !['done', 'stalled'].includes(this.lastEnd)) return false;
    if (this.lastLocalSpeechAt > this.pausedAt) this.resume();
    this.startTask('voice', this.lastLocalSpeechAt || Date.now());
    return true;
  }

  // Gemini 没有“开始回复”的信号，收到内容就算开始了。
  // Boson 有（onResponding），不能在这里算：它常常边说边操作，工具做完时上一句话可能还没说完，
  // 这时收到的声音属于上一条回复，要等的下一条还没开始。
  outputArrived() {
    if (this.live?.hasVad) return;
    this.expecting = false;
    this.stayOpen();
  }

  onResponding() {
    if (!this.task && !this.deciding) {
      this.log('没有用户输入，取消模型自己发起的回复');
      this.live?.cancel();
      return;
    }
    this.expecting = false;
    this.responding = true;
    this.logReply('…（没说完）');
    this.hush();
    this.acted = false;
    this.touch();
    this.output({ type: 'responding' });
  }

  // 工具做完了，不等旁白生成完，已经请模型做下一步。旁白本来就没有播。
  onCut() {
    this.logReply();
    this.hush();
    this.responding = false;
    this.expecting = true;
    this.touch();
  }

  onTurnComplete({ cancelled, lost, asked, more, final } = {}) {
    if (lost && this.task && !this.deciding) {
      this.log(`服务端自己取消了这次回复${asked ? '' : '，等一下就重新请求'}`);
      this.responding = false;
      this.expecting = true;
      this.touch(asked ? 0 : LOST_MS);
      this.hush(this.narrating);
    }
    if (cancelled) {
      this.logReply('…（被打断）');
      return;
    }
    if (!this.live?.hasVad) {
      if (!more) {
        this.onRoundOver(final);
        return;
      }
      // 它标明还没做完：刚才说的是边想边说的进度。还没播的就不播了，任务接着算。
      if (this.task && this.replyText.trim()) this.task.promise = this.replyText;
      if (!this.voiced) this.hush(true);
      this.logReply();
      this.hush();
      this.touch();
      return;
    }
    this.release();
    const reply = this.replyText;
    this.logReply();
    this.answered = this.acted || Boolean(reply.trim());
    this.promised = !this.acted && isPromise(reply);
    if (reply && !this.narrating) this.lastReply = reply;
    this.responding = false;
    // 这条说完了，下一条重新判断是不是旁白。
    this.hush();
    this.maybeFinish();
  }

  onToolCalls(calls) {
    if (!this.accept()) return;
    this.outputArrived();
    this.acted = true;
    if (this.task) this.task.promise = '';
    // 已经播出声的就让它说完，不从中间掐断。
    if (!this.voiced) this.hush(true);
    if (!this.live?.hasVad) this.logReply();
    this.noteFirstOutput();
    for (const call of calls) {
      // batch：同一条回复里的几个调用。Gemini 是一起送来的，Higgs 是陆续到的，靠回复的编号认。
      const entry = { call, steps: stepsOf(call), batch: call.reply || calls, epoch: this.epoch, live: this.live, running: false, valid: true };
      this.calls.set(call.id, entry);
      for (const step of entry.steps) {
        const shown = this.hidePassword(unwrap(step));
        this.output({ type: 'tool', phase: 'start', id: step.id, name: shown.name, detail: describe(shown.name, shown.args, this.label(shown)) });
      }
      this.queue = this.queue.then(() => this.runCall(entry)).catch((err) => this.log(`工具执行异常：${err.message}`));
    }
  }

  // 填进密码框的内容，界面上只显示圆点，和网页里一样。
  hidePassword(shown) {
    if (shown.name !== 'type_text' || !this.ctx.toolRunner.isPassword?.(shown.args?.ref)) return shown;
    return { ...shown, args: { ...shown.args, text: '•'.repeat([...String(shown.args.text ?? '')].length) } };
  }

  label({ args }) {
    const ref = args?.ref || args?.to;
    return ref ? this.ctx.toolRunner.label?.(ref) || '' : '';
  }

  // 用户说话或打字了：暂停的任务可以接着做。
  resume() {
    this.pausedAt = 0;
    this.pausedCalls = 0;
  }

  // 连续多少步没有带来任何新东西。翻页、滚动后读到了新内容就重新计数，所以正常的长任务不受影响。
  countRepeats(call, result) {
    if (!this.task) return 0;
    const plain = ({ loadMs, events, steps, ...rest }) => (steps ? { ...rest, steps: steps.map(plain) } : rest);
    const step = JSON.stringify([call.name, call.args, plain(result)]);
    this.task.repeats = this.task.seen.has(step) ? this.task.repeats + 1 : 0;
    this.task.seen.add(step);
    return this.task.repeats;
  }

  async runCall(entry) {
    // 用户正在说话时先不动手，等确定要不要接着做。
    while (this.deciding) await this.deciding.done;
    if (!entry.valid) return;
    const { call, steps } = entry;
    // 原地打转，已经暂停：用户回答之前什么都不做。
    if (this.pausedAt) {
      for (const step of steps) this.log(`${unwrap(step).name} 没有执行：任务暂停了，在等用户回答`);
      this.pausedCalls += 1;
      if (this.pausedCalls >= PAUSED_CALLS) {
        this.halt('loop');
        return;
      }
      this.skip(steps);
      this.calls.delete(call.id);
      this.answer(entry, { ok: false, skipped: true, error: '任务已经暂停，这一步没有执行。先问用户接下来怎么办，等他回答' });
      return;
    }
    // 同一条回复里前面有一步没做成，后面的就不做了：密码没填进去，不该接着点登录。
    if (entry.batch === this.failedBatch) {
      for (const step of steps) this.log(`${unwrap(step).name} 没有执行：同一条回复里前面有一步没做成`);
      this.skip(steps);
      this.calls.delete(call.id);
      this.answer(entry, { ok: false, skipped: true, error: '前面有一步没做成，这一步没有执行' });
      return;
    }
    entry.running = true;
    const listed = steps[0].id !== call.id;
    if (listed) this.log(`按顺序做 ${steps.length} 步：${steps.map((step) => unwrap(step).name).join('、')}`);
    const { result, image } = listed ? await this.runSteps(entry) : await this.perform(entry, steps[0]);
    const handover = this.owesHandover && entry.valid ? await this.handOver() : '';
    this.calls.delete(call.id);
    const repeats = entry.valid ? this.countRepeats(call, result) : 0;
    if (repeats >= LOOP_PAUSE_STEPS) {
      this.log(`连续 ${repeats} 步没有新进展，任务暂停，请模型问用户`);
      this.pausedAt = Date.now();
      result.hint = `连续 ${repeats} 步的操作和结果都和之前一样。任务已经暂停，用户回答之前不再执行任何操作。用一句话告诉用户卡在哪里，问他接下来怎么办`;
    } else if (repeats >= LOOP_HINT_STEPS) result.hint = `最近 ${repeats} 步的操作和结果都和之前一样，没有新进展。`;
    if (handover) result.handover = handover;
    this.answer(entry, result, image);
  }

  // 从上到下做一张清单。有一步没做成、或者用户说了新的话，剩下的就不做，并且告诉模型做到了哪里。
  async runSteps(entry) {
    const { steps } = entry;
    const done = [];
    let image;
    let why = '';
    for (const step of steps) {
      while (this.deciding) await this.deciding.done;
      if (!entry.valid) {
        why = '中途被用户打断';
        break;
      }
      const { result, image: seen, failed: stop } = await this.perform(entry, step);
      image = seen || image;
      done.push(result);
      if (!stop) continue;
      why = `第 ${done.length} 步没有做成`;
      break;
    }
    const rest = steps.slice(done.length);
    this.skip(rest);
    if (rest.length) why += `，后面 ${rest.length} 步没有执行`;
    if (rest.length) this.log(`${why}：${rest.map((step) => unwrap(step).name).join('、')}`);
    const failed = rest.length > 0 || done.at(-1)?.ok === false;
    const report = steps.map((step, i) => ({ step: i + 1, tool: unwrap(step).name, ...(done[i] || { ok: false, skipped: true }) }));
    return { image, result: { ok: !failed, ...(failed ? { error: why } : {}), steps: report } };
  }

  // 做一步：照模型写的执行，不改内容；记日志和运行记录，更新界面。
  async perform(entry, step) {
    if (this.task) this.task.steps += 1;
    this.touch();
    const started = Date.now();
    // 点完页面可能就变了，名称要先记下来。
    let shown = unwrap(step);
    const label = this.label(shown);
    const recorded = this.ctx.runs?.begin(shown.name, shown.args, label);
    shown = this.hidePassword(shown);
    const { image, ...result } = await this.ctx.toolRunner.execute(step.name, step.args);
    recorded?.(result);
    if (image && !this.live?.canSee) result.note = '图片已经存成文件。你看不到图片内容，不要猜';
    const ms = Date.now() - started;
    if (entry.valid && this.task) this.task.toolMs += ms;
    const doing = describe(shown.name, shown.args, label, result.ok === false ? null : result);
    this.handover.step(this.task?.id ?? this.taskCount, shown.name, `${doing}${label && !doing.includes(label) ? `（${label}）` : ''}`, result);
    this.log(`${shown.name} ${brief(shown.args)}${label ? `（${maskNumbers(label)}）` : ''} ${ms}ms ${result.moved ? '（页面换了）' : ''}${result.new_tab ? '（开了新标签页）' : ''}${result.receipt ? `（回执 ${maskNumbers(JSON.stringify(result.receipt)).slice(0, 200)}）` : ''}${result.events ? `（通知：${result.events.map(({ event }) => event).join('、')}）` : ''}${result.ok === false ? `失败：${result.error}` : result.usage ? '先给出用法' : '完成'}`);
    this.send({ type: 'tool', phase: 'end', id: step.id, name: shown.name, ms, ok: result.ok !== false, detail: describe(shown.name, shown.args, label, result) });
    // 只给了用法、没有执行的，也算没做成。
    const failed = result.ok === false || Boolean(result.usage);
    if (failed) {
      this.failedBatch = entry.batch;
    }
    return { result, image, failed };
  }

  // 把一步的结果交给模型。
  answer({ call, valid, live }, result, image) {
    // 已经换了新会话：新的那边没有这一步，不用交代。
    if (live !== this.live) return;
    // 同一条回复里的几个调用都做完，再请模型接着做，免得它看到一半结果就抢着往下走。
    // 用户正在插话时也不用请，他说完后服务端会自动回复，并且会看到这个结果。
    const reply = valid && !this.deciding && ![...this.calls.values()].some((other) => other.valid);
    // 读到新内容、或者没做成时，值得想一想再继续；其他时候直接接着做。
    if (image || [result, ...(result.steps || [])].some((one) => READ_FIELDS.some((field) => one[field]) || one.missing || one.usage || one.ok === false)) this.thinkNext = true;
    const asked = this.live?.sendToolResponses([{ id: call.id, name: call.name, response: result, ...(image && this.live.canSee ? { image } : {}) }], { reply, quiet: !valid, think: this.thinkNext, now: !this.voiced });
    if (reply) this.thinkNext = false;
    if (reply && !this.live?.hasVad) {
      this.logReply();
      this.hush();
    }
    if (reply && asked) this.expecting = true;
    this.touch();
    this.maybeFinish();
  }

  // ---------- 语音会话 ----------

  createLiveSession() {
    const config = this.ctx.settings();
    const label = settings.PROVIDERS[config.provider].label;
    if (config.provider === 'higgs') {
      if (!config.bosonApiKey) return { error: `还没有配置 Boson API Key：请点右上角的模型名称，选择 ${label} 并填写密钥` };
      return {
        label,
        session: new HiggsSession({
          apiKey: config.bosonApiKey,
          model: config.higgsModel,
          systemInstruction: SYSTEM_PROMPT,
          tools: this.ctx.toolDeclarations,
          voice: config.higgsVoice,
          thinking: config.higgsThinking,
          silenceMs: config.silenceMs,
          vadThreshold: config.vadThreshold,
        }),
      };
    }
    if (!config.geminiApiKey) {
      return { error: '还没有配置 Gemini API Key：请点右上角的模型名称填写密钥，或设置系统环境变量 GEMINI_API_KEY' };
    }
    return {
      label,
      session: new LiveSession({
        apiKey: config.geminiApiKey,
        model: config.geminiModel,
        systemInstruction: SYSTEM_PROMPT,
        tools: this.ctx.toolDeclarations,
        voice: config.geminiVoice,
        thinkingLevel: config.geminiThinking,
        silenceMs: config.silenceMs,
      }),
    };
  }

  cooldown() {
    return Math.min(RECONNECT_COOLDOWN * 2 ** Math.max(this.failures - 1, 0), MAX_COOLDOWN);
  }

  noteFailure(message, fatal) {
    this.failures += 1;
    this.failedAt = Date.now();
    // 密钥无效、余额不足这类错误重试也没用：停止自动重连，等用户改设置或重新打开麦克风。
    if (fatal) this.blocked = message;
  }

  // explicit 表示用户主动操作（打开麦克风、发送文字），这时不受重连等待时间限制。
  async ensureLive({ explicit = false } = {}) {
    if (this.live?.isOpen) return this.live;
    // 正在连接时，所有调用共用同一次连接。麦克风每 40 毫秒送来一帧音频，
    // 以前每一帧都会新建一个连接，同时向服务端发起几十上百个会话。
    if (this.pendingLive) return this.pendingLive;
    if (explicit) this.blocked = '';
    else if (this.blocked || Date.now() - this.failedAt < this.cooldown()) return null;
    const pending = this.openLive().finally(() => {
      if (this.pendingLive === pending) this.pendingLive = null;
    });
    this.pendingLive = pending;
    return pending;
  }

  bind(live, label) {
    const on = (event, handler) => live.on(event, (...args) => {
      if (this.live === live) handler(...args);
    });
    on('audio', (buffer) => {
      if (!this.accept()) return;
      this.outputArrived();
      this.speak(buffer);
    });
    on('outputTranscription', (text) => {
      if (!this.accept()) return;
      this.outputArrived();
      this.replyText += text;
      this.speak({ type: 'transcript', role: 'model', text });
    });
    on('inputTranscription', ({ text, final }) => this.onUserText(text, final));
    on('vad', (state) => (state === 'start' ? this.onSpeechStart() : this.onSpeechStop()));
    on('responding', () => this.onResponding());
    on('cut', () => this.onCut());
    on('progress', () => this.touch());
    on('usage', ({ input, output }) => {
      if (!this.task) return;
      this.task.tokensIn += input;
      this.task.tokensOut += output;
    });
    on('context', (tokens, info) => this.onContext(tokens, info));
    on('turnComplete', (info) => this.onTurnComplete(info));
    on('toolCall', (calls) => this.onToolCalls(calls));
    on('toolCallCancellation', (ids) => {
      for (const id of ids) {
        const entry = this.calls.get(id);
        if (!entry) continue;
        entry.valid = false;
        if (entry.running) continue;
        this.calls.delete(id);
        this.skip(entry.steps);
      }
    });
    // 只有 Gemini 会发：用户插话，它停止了生成。
    on('interrupted', () => {
      this.resume();
      this.epoch += 1;
      this.dropCalls(() => true, '用户说了新的话，这一步没有执行');
      this.hush();
      this.expecting = false;
      this.interrupt();
      this.endTask('interrupted');
    });
    on('goAway', () => this.log('语音会话即将被服务端回收，下次开口会自动重新连接'));
    live.on('retry', (message) => this.send({ type: 'warning', message: `${label}：${message}。稍后自动重试…` }));
    live.on('serverError', (message, info) => {
      if (info?.fatal) {
        this.noteFailure(message, true);
        this.send({ type: 'error', message: `${label}：${message}` });
        return;
      }
      this.send({ type: 'warning', message: `${label}：${message}` });
      this.responding = false;
      this.maybeFinish();
    });
    live.on('close', ({ code, reason, hint }) => {
      if (this.live !== live) return;
      this.live = null;
      this.reset('disconnected');
      if (!live.wasOpen) return;
      this.log(`语音会话断开了（代码 ${code}）：${reason || hint || '没有说明原因'}。重新连接后，模型不记得前面的对话`);
      if (Date.now() - live.openedAt < SHORT_SESSION_MS) this.noteFailure(reason || hint, code === 3000 || code === 4429);
      if (code === 1000) return;
      this.send({ type: 'error', message: `语音会话已断开（代码 ${code}）：${reason || hint || '请检查网络'}` });
    });
  }

  async openLive() {
    this.live?.end();
    this.live = null;
    const generation = this.generation;
    const created = this.createLiveSession();
    if (created.error) {
      this.noteFailure(created.error, true);
      this.send({ type: 'error', message: created.error });
      return null;
    }
    const live = created.session;
    this.bind(live, created.label);
    try {
      await live.connect();
    } catch (err) {
      if (generation !== this.generation) return null;
      this.noteFailure(err.message, err.fatal);
      const wait = err.fatal ? '修改设置或重新打开麦克风后再连接' : `${Math.round(this.cooldown() / 1000)} 秒后可重试`;
      this.send({ type: 'error', message: `${err.message}（${wait}）` });
      this.log(`${created.label} 连接失败：${err.message}`);
      return null;
    }
    if (generation !== this.generation) {
      live.end();
      return null;
    }
    live.openedAt = Date.now();
    this.live = live;
    this.freshContext();
    this.failures = 0;
    this.blocked = '';
    this.log(`${created.label} 会话已建立（${live.route === 'proxy' ? '走代理' : '直连'}，思考强度：${settings.thinkingOf(this.ctx.settings()) || '默认'}）`);
    return live;
  }

  // 语音会话没了：清掉所有进行中的状态。
  reset(reason) {
    this.epoch += 1;
    this.speaking = false;
    this.settle();
    for (const entry of this.calls.values()) entry.valid = false;
    this.calls.clear();
    this.hush(this.narrating);
    this.responding = false;
    this.expecting = false;
    this.endTask(reason);
  }

  // 结束现在这个语音会话，下次说话或打字时重新连。
  dropLive() {
    this.generation += 1;
    this.resume();
    const live = this.live;
    this.live = null;
    this.pendingLive = null;
    live?.end();
    this.reset('stopped');
    this.failedAt = 0;
    this.failures = 0;
    this.blocked = '';
  }

  // 新会话：模型忘掉前面说过的话和看过的页面。浏览器里的网页不动。
  startOver() {
    this.dropLive();
    this.said = [];
    this.handover.clear();
    this.lastReply = '';
    this.thinkNext = false;
    this.speechEndedAt = 0;
    this.saveRun();
    this.ctx.runs?.end();
    this.log('开始新会话');
    this.send({ type: 'fresh' });
  }

  applySettings() {
    this.dropLive();
    this.send({ type: 'settings', ...settings.publicView(this.ctx.settings()) });
  }

  // ---------- 界面发来的声音和操作 ----------

  trackSpeech(buffer) {
    const samples = new Int16Array(buffer.buffer, buffer.byteOffset, buffer.byteLength >> 1);
    let sum = 0;
    let count = 0;
    for (let i = 0; i < samples.length; i += 4) {
      sum += samples[i] * samples[i];
      count += 1;
    }
    if (count === 0 || Math.sqrt(sum / count) < SPEECH_RMS) return;
    const now = Date.now();
    this.watchServerHearing(now);
    this.lastLocalSpeechAt = now;
  }

  // 本地检测到一段新的说话（之前安静了一阵）时开始计时：服务端迟迟没有检测到说话，就告诉用户卡在哪。
  watchServerHearing(now) {
    const fresh = now - this.lastLocalSpeechAt > LOCAL_QUIET_MS;
    if (!fresh || !this.live?.hasVad) return;
    this.localSpeechAt = now;
    clearTimeout(this.hearTimer);
    this.hearTimer = setTimeout(() => {
      if (this.serverHeardAt >= this.localSpeechAt || !this.micOn || !this.live?.isOpen) return;
      // 只响了一下就没了的声音，多半是噪音，不用提示。
      if (this.lastLocalSpeechAt - this.localSpeechAt < 600 || Date.now() - this.hearWarnedAt < 20000) return;
      this.hearWarnedAt = Date.now();
      this.send({
        type: 'warning',
        message: '收到了你的声音，但 Boson 没听出你在说话。靠近麦克风再说一次；经常这样的话，到设置里把“说话检测灵敏度”调到“高”。',
      });
    }, SERVER_HEAR_TIMEOUT_MS);
  }

  async onAudio(buffer) {
    // 全是静音时不值得为它重新建立会话。
    if (!this.live?.isOpen && !this.pendingLive && !buffer.some((byte) => byte !== 0)) return;
    const live = await this.ensureLive();
    if (!live || !this.micOn) return;
    live.sendAudio(buffer);
    this.trackSpeech(buffer);
  }

  async onControl(message) {
    switch (message.type) {
      case 'mic':
        if (this.micOn && !message.on) this.saveRun();
        this.micOn = Boolean(message.on);
        if (this.micOn) await this.ensureLive({ explicit: true });
        else this.live?.finishSpeech?.();
        this.send({ type: 'mic', on: this.micOn });
        break;
      case 'text':
        if (message.text?.trim()) await this.onText(message.text.trim());
        break;
      case 'stop':
        this.halt('stopped');
        break;
      case 'new':
        this.startOver();
        break;
      case 'unplayed':
        this.live?.truncate?.(Number(message.ms) || 0);
        break;
      default:
        break;
    }
  }

  async onText(text) {
    const live = await this.ensureLive({ explicit: true });
    if (!live) {
      this.send({ type: 'idle' });
      return;
    }
    this.epoch += 1;
    this.resume();
    this.settle();
    this.endTask('interrupted');
    live.cancel();
    this.dropCalls(() => true, '用户改了要求，这一步没有执行');
    this.hush();
    this.playingUntil = 0;
    this.responding = false;
    this.startTask('text');
    this.said = [...this.said, { id: this.task.id, text }].slice(-MAX_SAID);
    this.showSaid(text);
    live.sendText(text);
    this.expecting = true;
    this.touch();
  }

  close() {
    clearTimeout(this.hearTimer);
    this.generation += 1;
    const live = this.live;
    this.live = null;
    live?.end();
    this.reset('disconnected');
    clearTimeout(this.idleTimer);
    this.saveRun({ last: true });
    this.ctx.runs?.end();
  }
}

module.exports = { ClientSession, describe, isNoise, isPromise, isUnfinished };
