const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
socket.binaryType = 'arraybuffer';

const el = (id) => document.getElementById(id);
const stage = el('stage');
const feed = el('feed');
const micButton = el('mic');
const micSelect = el('micSelect');

const CAPTURE_FRAME_MS = 40;
const PLAYBACK_RATE = 24000;
// 播放结束后再等一小会儿才算安静，避开扬声器的尾音。
const ECHO_TAIL_MS = 350;
// 打开麦克风后这么久，音量一直接近 0，就提示麦克风没有声音。
const SILENT_CHECK_MS = 4000;
const SILENT_PEAK = 300;
const INFO_MS = 3000;

const TOOL_NAMES = {
  open_page: '打开网页',
  read_page: '查看页面',
  find: '查找',
  click: '点击',
  type_text: '输入',
  press_key: '按键',
  close_popup: '关闭弹窗',
  scroll_page: '滚动页面',
  go_back: '返回上一页',
  tab: '标签页',
  dom_get_img: '保存图片',
  input_select: '选择',
  input_drag: '拖动',
  input_move: '移动鼠标',
  input_click: '双击',
  page_click: '点击位置',
  page_go: '前进后退',
  page_reload: '刷新页面',
  page_screenshot: '截图',
  page_handle_dialog: '处理弹窗',
  file_handle_chooser: '上传文件',
  download_start: '下载',
  download_list: '查看下载',
  download_control: '控制下载',
};

const STATUS = {
  starting: '正在启动',
  idle: '点麦克风开始说话',
  connecting: '正在连接语音模型',
  listening: '正在听',
  hearing: '听到你在说话',
  thinking: '正在想',
  working: '正在操作浏览器',
  replying: '正在回复',
  closed: '已断开，请重新打开程序',
  hearingOver: '听到了，正在想',
  unclear: '没听清，再说一次',
};

const ICONS = {
  done: '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 5.2l2.4 2.4 4.6-5"/></svg>',
  skipped: '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 5h6"/></svg>',
  failed: '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 2l6 6M8 2l-6 6"/></svg>',
};

const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};
const seconds = (ms) => `${(ms / 1000).toFixed(ms < 9950 ? 2 : 1)} 秒`;
const sendJson = (payload) => {
  if (socket.readyState !== 1) return false;
  socket.send(JSON.stringify(payload));
  return true;
};

let view = {};
let micOn = false;

// ---------- 状态 ----------

// 界面状态都由这几个事实推出来，不会出现“事情结束了，状态还卡着”。
const now = {
  ready: false,
  closed: false,
  connecting: false, // 麦克风打开了，语音模型还没连上
  hearing: false, // 模型听到用户在说话
  deciding: false, // 用户说完了，还没开始处理
  task: false, // 有任务在进行
  replying: false, // 模型正在说（不只是在想下一步）
  unclearUntil: 0, // 刚才那句没听清，提示到什么时候
};
// 还没做完的步骤：调用 id → 那一行。
const openSteps = new Map();
let playTimer = 0;

const isPlaying = () => performance.now() < playingUntil;

function statusName() {
  if (now.closed) return 'closed';
  if (!now.ready) return 'starting';
  if (now.hearing) return 'hearing';
  if (openSteps.size) return 'working';
  if (isPlaying()) return 'replying';
  if (now.deciding) return 'hearingOver';
  if (now.task) return now.replying ? 'replying' : 'thinking';
  if (now.connecting) return 'connecting';
  if (performance.now() < now.unclearUntil) return 'unclear';
  return micOn ? 'listening' : 'idle';
}

// ---------- 趴在输入框上的小猫 ----------

const SLEEP_MS = 45000;
// 等模型超过这么久，就把等了多久写出来。
const SLOW_MS = 3000;
const perchCat = CAT.make();
el('perch').append(perchCat);
let asleep = false;
let sleepTimer = 0;
let waitingSince = 0;
let shownStatus = '';

// 光标在输入框里，而且不是刚发出去、正在等结果。
const isTyping = () => document.activeElement === el('textInput') && Boolean(el('textInput').value || !now.task);

function perchMood(name) {
  if (name === 'hearing') return 'hear';
  if (isTyping()) return 'type';
  if (['hearingOver', 'thinking', 'working', 'replying'].includes(name)) return 'watch';
  return asleep ? 'sleep' : 'rest';
}

function showCat(name) {
  const typing = isTyping();
  el('textForm').classList.toggle('typing', typing);
  if (name !== shownStatus || typing) {
    // 45 秒没人理它就睡着，一有动静就醒。
    asleep = false;
    clearTimeout(sleepTimer);
    if (name === 'idle' && !typing) {
      sleepTimer = setTimeout(() => {
        asleep = true;
        refresh();
      }, SLEEP_MS);
    }
  }
  shownStatus = name;
  const mood = perchMood(name);
  if (perchCat.dataset.mood !== mood) {
    perchCat.dataset.mood = mood;
    CAT.setMouth(perchCat, mood === 'sleep' ? 0 : 1);
  }
}

// 等得久了要说清楚：听到了，在等模型。否则用户会再说一遍，而再说一遍会让它从头开始。
function showWaiting() {
  const name = statusName();
  const waiting = name === 'thinking' || name === 'hearingOver';
  if (!waiting) waitingSince = 0;
  else if (!waitingSince) waitingSince = performance.now();
  if (!turn) return;
  const waited = waiting ? performance.now() - waitingSince : 0;
  turn.pending.hidden = waited < SLOW_MS;
  if (waited >= SLOW_MS) turn.pending.textContent = `听到了，模型还没回应，已经 ${Math.floor(waited / 1000)} 秒。不用再说一遍，没有回应会自动重试。`;
}

setInterval(showWaiting, 500);

function refresh() {
  const name = statusName();
  const text = STATUS[name];
  el('dock').dataset.state = name;
  showCat(name);
  showWaiting();
  if (el('status').textContent !== text) el('status').textContent = text;
  const busy = now.task || isPlaying();
  el('stop').hidden = !busy;
  el('dock').classList.toggle('busy', now.task);
}

// ---------- 提示条 ----------

let noticeTimer = 0;

function showNotice(text, tone = 'problem') {
  const box = el('notice');
  // 普通消息不盖掉还没处理的问题。
  if (tone === 'info' && !box.hidden && !box.classList.contains('info')) return;
  clearTimeout(noticeTimer);
  el('noticeText').textContent = text;
  box.className = `notice ${tone}`;
  box.hidden = false;
  if (tone === 'info') noticeTimer = setTimeout(hideNotice, INFO_MS);
}

function hideNotice() {
  clearTimeout(noticeTimer);
  el('notice').hidden = true;
}

el('noticeClose').addEventListener('click', hideNotice);

// ---------- 对话：一句话 → 步骤 → 回复 → 用时 ----------

let turn = null;
// 任务编号 → 对话里的那一段。
const tasks = new Map();
// 打字时先在本机显示，服务端确认开始时就不再新建一段。
let typedAhead = false;
// 是否跟着最新内容往下滚。用户往上翻时停下来，回到底部再继续。
let follow = true;
let lastTop = 0;

function newTurn() {
  el('welcome').hidden = true;
  turn?.root.classList.remove('now');
  const root = make('article', 'turn now');
  const body = make('div', 'answer');
  const pending = make('p', 'pending');
  pending.hidden = true;
  pending.setAttribute('aria-live', 'off');
  body.append(pending);
  root.append(body);
  if (turn) turn.pending.hidden = true;
  waitingSince = 0;
  turn = { root, body, pending, said: null, saidText: '', steps: null, reply: null, timing: null, firstMs: null, final: false };
  feed.append(root);
  follow = true;
  keepUp();
  return turn;
}

function keepUp() {
  if (follow) stage.scrollTop = stage.scrollHeight;
  el('latest').hidden = follow;
}

stage.addEventListener('scroll', () => {
  const top = stage.scrollTop;
  const atBottom = stage.scrollHeight - stage.clientHeight - top <= 4;
  if (atBottom) follow = true;
  else if (top < lastTop - 1) follow = false;
  lastTop = top;
  el('latest').hidden = follow;
});

el('latest').addEventListener('click', () => {
  follow = true;
  keepUp();
});

function showUserText(text, final) {
  let whole = text;
  if (!turn) newTurn();
  if (turn.final) {
    if (text === turn.saidText) return;
    // 同一句话分几段送来：有的服务每次发全文，有的只发新增部分。
    whole = text.startsWith(turn.saidText) ? text : turn.saidText + text;
  }
  if (!turn.said) {
    turn.said = make('p', 'said');
    turn.said.append(make('span', 'words'));
    turn.root.prepend(turn.said);
  }
  turn.said.firstChild.textContent = whole;
  turn.said.classList.toggle('hearing', !final);
  if (final) {
    turn.saidText = whole;
    turn.final = true;
    // 先让浏览器画出松开的样子，四角才有收拢锁定的过程。
    turn.said.getBoundingClientRect();
    turn.said.classList.add('locked');
  }
  keepUp();
}

function showReply(text) {
  const current = turn || newTurn();
  if (!current.reply) {
    current.reply = make('p', 'reply');
    current.body.append(current.reply);
    if (current.timing) current.body.append(current.timing);
  }
  // 每条新的回复另起一行，免得“我先看看”和后面的结果挤在一起。
  if (current.newLine && current.reply.textContent) current.reply.textContent += '\n';
  current.newLine = false;
  current.reply.textContent += text;
  keepUp();
}

function showStep(message) {
  if (message.phase === 'start') {
    const current = turn || newTurn();
    if (!current.steps) {
      current.steps = make('ol', 'steps');
      if (current.said) current.said.after(current.steps);
      else current.root.prepend(current.steps);
    }
    const row = make('li', 'step running');
    row.append(make('span', 'dot'), make('span', 'name', TOOL_NAMES[message.name] || message.name), make('span', 'detail', message.detail), make('span', 'took'));
    current.steps.append(row);
    openSteps.set(message.id ?? message.name, row);
    refresh();
    keepUp();
    return;
  }
  const key = message.id ?? message.name;
  const row = openSteps.get(key);
  if (!row) return;
  openSteps.delete(key);
  if (message.skipped) {
    skipStep(row);
    refresh();
    return;
  }
  row.className = `step ${message.ok ? 'done' : 'failed'}`;
  row.querySelector('.dot').innerHTML = message.ok ? ICONS.done : ICONS.failed;
  // 模型按 Escape 关弹窗时，实际点的是关闭按钮：名称也跟着改。
  row.querySelector('.name').textContent = TOOL_NAMES[message.name] || message.name;
  row.querySelector('.detail').textContent = message.detail || '';
  row.querySelector('.detail').title = message.detail || '';
  row.querySelector('.took').textContent = seconds(message.ms);
  refresh();
}

function skipStep(row) {
  row.className = 'step skipped';
  row.querySelector('.dot').innerHTML = ICONS.skipped;
  row.querySelector('.detail').textContent = '没有执行';
}
// 任务结束时写一行总结。不管什么原因结束，都要写清楚。
function endTurn({ id, reason, steps, totalMs, toolMs, modelMs }) {
  const ended = tasks.get(id);
  tasks.delete(id);
  // 还在转圈的步骤：正在执行的那一步停不下来，做完后会自己更新；这里先不让它转。
  for (const row of openSteps.values()) if (reason !== 'done') skipStep(row);
  if (reason !== 'done') openSteps.clear();
  if (!ended) return;
  const did = steps ? `，做了 ${steps} 步` : '';
  const texts = {
    interrupted: `被新的指令打断${did}`,
    stopped: `已停止${did}`,
    loop: `连续很多步都没有新进展，先停下来了${did}。换个说法，或者告诉它下一步怎么做`,
    stalled: steps ? `模型没有接着做下去${did}。说“继续”可以让它接着做` : '模型一直没有回应，重新连接后也没有。可能是网络或模型服务的问题，过一会儿再试',
    noise: '没听清，先停下来了',
    silent: `模型没有给出回应${did}。换个说法再说一次，或者说“继续”`,
    unfinished: `它说要继续，但一直没有动手${did}。说“继续”可以再试一次`,
    disconnected: `连接断开，任务结束了${did}`,
  };
  const parts = [];
  if (ended.firstMs !== null) parts.push(`${seconds(ended.firstMs)}后开始响应`);
  if (steps) parts.push(`共 ${steps} 步`);
  parts.push(`用时 ${seconds(totalMs)}${steps ? `（等模型 ${seconds(modelMs)}，操作网页 ${seconds(toolMs)}）` : ''}`);
  if (!ended.timing) ended.timing = make('p', 'timing');
  ended.timing.textContent = texts[reason] || parts.join('，');
  ended.body.append(ended.timing);
  keepUp();
}

// 新会话：清空界面，回到开头的提示。以前的内容在“对话记录”文件夹里还有。
function clearTalk() {
  stopPlayback();
  hideNotice();
  feed.replaceChildren();
  tasks.clear();
  openSteps.clear();
  turn = null;
  typedAhead = false;
  Object.assign(now, { hearing: false, deciding: false, task: false, replying: false, unclearUntil: 0 });
  el('welcome').hidden = false;
  follow = true;
  keepUp();
}

el('newSession').addEventListener('click', () => sendJson({ type: 'new' }));

// ---------- 波形：暗灰是被挡住的杂音，亮灰是送给模型的声音，橙色是模型确认听到的说话 ----------

const trace = el('trace');
const pen = trace.getContext('2d');
const BAR = 3;
const GAP = 2;
let bars = [];
let hasVad = false;

function drawTrace() {
  const scale = window.devicePixelRatio || 1;
  const width = trace.clientWidth;
  const height = trace.clientHeight;
  if (trace.width !== Math.round(width * scale) || trace.height !== Math.round(height * scale)) {
    trace.width = Math.round(width * scale);
    trace.height = Math.round(height * scale);
  }
  pen.setTransform(scale, 0, 0, scale, 0, 0);
  pen.clearRect(0, 0, width, height);
  const count = Math.floor((width + GAP) / (BAR + GAP));
  bars.length = Math.min(bars.length, count);
  for (let i = 0; i < count; i += 1) {
    const bar = bars[i];
    const tall = bar ? Math.max(BAR, bar.level * height) : BAR;
    pen.fillStyle = bar ? (bar.heard ? '#ff6a1a' : bar.sent ? '#c9ced3' : '#5b6269') : '#2b3035';
    pen.beginPath();
    pen.roundRect(i * (BAR + GAP), (height - tall) / 2, BAR, tall, BAR / 2);
    pen.fill();
  }
}

function markHeard(count) {
  for (const bar of bars.slice(0, count)) if (bar.sent && bar.level > 0.12) bar.heard = true;
}

function resetTrace() {
  bars = [];
  trace.dataset.level = '0';
  drawTrace();
}

new ResizeObserver(drawTrace).observe(trace);

// ---------- 播放 ----------

let playContext;
let player;
let playingUntil = 0;

async function ensurePlayback() {
  if (!playContext) {
    playContext = new AudioContext({ sampleRate: PLAYBACK_RATE });
    await playContext.audioWorklet.addModule('/pcm-player.js');
    player = new AudioWorkletNode(playContext, 'pcm-player', { outputChannelCount: [1] });
    player.connect(playContext.destination);
  }
  if (playContext.state === 'suspended') await playContext.resume();
}

async function playAudio(buffer) {
  await ensurePlayback().catch(() => null);
  if (!player) return;
  // 服务端发送得比播放快，所以按音频长度推算什么时候真正播完。
  const length = (buffer.byteLength / 2 / PLAYBACK_RATE) * 1000;
  playingUntil = Math.max(performance.now(), playingUntil) + length;
  player.port.postMessage(buffer, [buffer]);
  clearTimeout(playTimer);
  playTimer = setTimeout(refresh, playingUntil - performance.now() + 60);
  refresh();
}

// 马上闭嘴，并告诉模型还有多少没播出来，免得它以为用户都听到了。
function stopPlayback() {
  const unplayed = playingUntil - performance.now();
  if (player) player.port.postMessage('clear');
  playingUntil = 0;
  clearTimeout(playTimer);
  if (unplayed > 0) sendJson({ type: 'unplayed', ms: Math.round(unplayed) });
}

// ---------- 麦克风 ----------

let captureContext;
let captureNode;
let stream = null;
let source = null;
let openedFor = '';
let devices = [];
let defaultLabel = '';
let micPeak = 0;
let silentTimer = 0;
let deviceTimer = 0;
let switching = Promise.resolve();
const gate = new SpeechGate();
let preroll = [];
let bargeIn = true;

// Windows 给默认设备加 “Default - ” 前缀，Chromium 给 USB 设备加 “(2ca3:4011)” 这样的编号，显示时都去掉。
const plainLabel = (label) =>
  label
    .replace(/^(Default|Communications|默认|默认值|通信|通讯)\s*-\s*/i, '')
    .replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '')
    .trim();

async function refreshDevices() {
  const all = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter((device) => device.kind === 'audioinput');
  const system = all.find((device) => device.deviceId === 'default');
  devices = all.filter((device) => !['default', 'communications'].includes(device.deviceId));
  if (!devices.length && system) devices = [system];
  defaultLabel = plainLabel(system?.label || devices[0]?.label || '');
  renderDevices();
}

function renderDevices() {
  const wanted = view.micLabel || '';
  const options = [];
  if (!devices.length) {
    options.push(new Option('没有找到麦克风', ''));
  } else {
    options.push(new Option(defaultLabel ? `跟随系统：${defaultLabel}` : '跟随系统默认麦克风', ''));
    for (const device of devices) if (device.label) options.push(new Option(plainLabel(device.label), device.label));
  }
  if (wanted && devices.length && !options.some((option) => option.value === wanted)) {
    options.push(new Option(`${plainLabel(wanted)}（没有连接，暂用系统默认）`, wanted));
  }
  micSelect.replaceChildren(...options);
  micSelect.value = devices.length ? wanted : '';
  micSelect.title = micSelect.selectedOptions[0]?.textContent || '';
  renderSetup();
}

// 选中的设备在就用它，不在就用系统默认的。
function pickDevice() {
  const chosen = view.micLabel && devices.find((device) => device.label === view.micLabel);
  if (chosen) return { id: chosen.deviceId, key: chosen.label, name: plainLabel(chosen.label) };
  return { id: '', key: `default:${defaultLabel}`, name: defaultLabel || '系统默认麦克风' };
}

function closeMic() {
  source?.disconnect();
  source = null;
  for (const track of stream?.getTracks() || []) {
    track.onended = null;
    track.stop();
  }
  stream = null;
  openedFor = '';
}

async function openMic() {
  const device = pickDevice();
  const next = await navigator.mediaDevices.getUserMedia({
    audio: {
      ...(device.id ? { deviceId: { exact: device.id } } : {}),
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  if (!captureContext) {
    captureContext = new AudioContext();
    await captureContext.audioWorklet.addModule('/pcm-capture.js');
    captureNode = new AudioWorkletNode(captureContext, 'pcm-capture', {
      processorOptions: { targetRate: 16000, frameSamples: (16000 * CAPTURE_FRAME_MS) / 1000 },
    });
    const sink = captureContext.createGain();
    sink.gain.value = 0;
    captureNode.connect(sink);
    sink.connect(captureContext.destination);
    captureNode.port.onmessage = (event) => onFrame(event.data);
  }
  if (captureContext.state === 'suspended') await captureContext.resume();
  closeMic();
  gate.reset();
  preroll = [];
  stream = next;
  openedFor = device.key;
  source = captureContext.createMediaStreamSource(stream);
  source.connect(captureNode);
  // 设备被拔掉时系统会结束这条音轨。
  stream.getAudioTracks()[0].onended = () => devicesChanged(0);
  return device;
}

function onFrame(buffer) {
  if (!micOn) return;
  const samples = new Int16Array(buffer);
  let sum = 0;
  for (const sample of samples) {
    sum += sample * sample;
    micPeak = Math.max(micPeak, Math.abs(sample));
  }
  const decibels = 20 * Math.log10(Math.sqrt(sum / samples.length) / 32768 + 1e-6);
  const playing = performance.now() < playingUntil + ECHO_TAIL_MS;
  const wasOpen = gate.open;
  const open = gate.push(decibels, playing) && (bargeIn || !playing);
  // 按分贝画，小声说话也看得出起伏。
  const level = Math.min(1, Math.max(0, (decibels + 58) / 44));
  trace.dataset.level = level.toFixed(2);
  el('dock').style.setProperty('--level', open ? level.toFixed(2) : '0');
  bars.unshift({ level, sent: open, heard: open && now.hearing });
  drawTrace();
  if (socket.readyState !== 1) return;
  if (!open) {
    preroll.push(buffer);
    if (preroll.length > SpeechGate.PREROLL) preroll.shift();
    // 一直送静音而不是停下不送，模型才知道用户说完了。
    socket.send(new ArrayBuffer(buffer.byteLength));
    return;
  }
  if (!wasOpen) {
    for (const earlier of preroll) socket.send(earlier);
    for (const bar of bars.slice(0, preroll.length + 1)) bar.sent = true;
  }
  preroll = [];
  socket.send(buffer);
}

const MIC_SETTING = /^Mac/.test(navigator.platform)
  ? '到“系统设置 → 隐私与安全性 → 麦克风”里打开 Web dive'
  : '到 Windows 的“设置 → 隐私和安全性 → 麦克风”里打开“允许桌面应用访问麦克风”';

function watchSilence(name) {
  clearTimeout(silentTimer);
  micPeak = 0;
  silentTimer = setTimeout(() => {
    if (!micOn || micPeak >= SILENT_PEAK) return;
    showNotice(
      `“${name}”没有声音。看看麦克风有没有静音、发射器开没开，或者在下面换一个麦克风。都不行的话，${MIC_SETTING}。`,
    );
  }, SILENT_CHECK_MS);
}

function micProblem(err) {
  switch (err.name) {
    case 'NotFoundError':
    case 'OverconstrainedError':
      return '没有找到麦克风。插上麦克风后这里会自动识别，也可以先打字。';
    case 'NotAllowedError':
      return `系统不让程序使用麦克风。请${MIC_SETTING}，再点一次麦克风。`;
    case 'NotReadableError':
      return '麦克风打不开，可能正被别的程序占用。关掉其他在用麦克风的程序，或者在下面换一个。';
    default:
      return `麦克风打不开：${err.message}`;
  }
}

// 插拔设备、改系统默认设备、手动选择，都走这里。只有真正要换设备时才重新打开。
function devicesChanged(delay = 400) {
  clearTimeout(deviceTimer);
  deviceTimer = setTimeout(() => {
    switching = switching.then(async () => {
      await refreshDevices();
      if (!micOn) return;
      const alive = stream?.getAudioTracks()[0]?.readyState === 'live';
      if (alive && pickDevice().key === openedFor) return;
      try {
        const device = await openMic();
        showNotice(`麦克风已换成“${device.name}”`, 'info');
        watchSilence(device.name);
      } catch (err) {
        setMic(false);
        showNotice(micProblem(err));
      }
    });
  }, delay);
}

navigator.mediaDevices.addEventListener('devicechange', () => devicesChanged());

micSelect.addEventListener('change', () => {
  view.micLabel = micSelect.value;
  micSelect.title = micSelect.selectedOptions[0]?.textContent || '';
  sendJson({ type: 'prefs', patch: { micLabel: view.micLabel } });
  hideNotice();
  devicesChanged(0);
});

function setMic(on) {
  micOn = on;
  micButton.setAttribute('aria-pressed', String(on));
  micButton.setAttribute('aria-label', on ? '关闭麦克风' : '打开麦克风');
  now.connecting = on;
  sendJson({ type: 'mic', on });
  if (!on) {
    clearTimeout(silentTimer);
    now.hearing = false;
    closeMic();
    resetTrace();
  }
  refresh();
}

micButton.addEventListener('click', async () => {
  if (micOn) {
    setMic(false);
    return;
  }
  hideNotice();
  micButton.disabled = true;
  try {
    await ensurePlayback();
    await refreshDevices();
    const device = await openMic();
    setMic(true);
    watchSilence(device.name);
    // 第一次授权之后才能拿到设备名称。
    refreshDevices();
  } catch (err) {
    closeMic();
    showNotice(micProblem(err));
  } finally {
    micButton.disabled = false;
  }
});

// ---------- 打字 ----------

async function sendText(text) {
  if (!text || socket.readyState !== 1) return;
  hideNotice();
  await ensurePlayback().catch(() => null);
  stopPlayback();
  newTurn();
  typedAhead = true;
  showUserText(text, true);
  now.deciding = true;
  refresh();
  sendJson({ type: 'text', text });
}

function stopTask() {
  stopPlayback();
  sendJson({ type: 'stop' });
  refresh();
}

el('stop').addEventListener('click', stopTask);
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !el('stop').hidden && !el('settings').open) stopTask();
});

el('textInput').addEventListener('focus', refresh);
el('textInput').addEventListener('blur', refresh);
el('textInput').addEventListener('input', () => {
  CAT.patter(perchCat);
  refresh();
});

el('textForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = el('textInput').value.trim();
  if (!text) return;
  el('textInput').value = '';
  sendText(text);
});

for (const button of document.querySelectorAll('.examples button')) {
  const text = button.textContent;
  button.replaceChildren(make('span', '', text));
  button.addEventListener('click', () => sendText(text));
}

// ---------- 开始前还差什么 ----------

let webcrossFound = true;
let setupTimer = 0;

function renderSetup() {
  const items = [];
  const gemini = view.provider === 'gemini';
  if (view.provider && view[gemini ? 'geminiKeySource' : 'bosonKeySource'] === 'none') {
    const item = make('li', '', `还没有填 ${gemini ? 'Gemini' : 'Boson'} 密钥`);
    const button = make('button', 'plain', '去填写');
    button.type = 'button';
    button.addEventListener('click', openSettings);
    item.append(button);
    items.push(item);
  }
  if (!webcrossFound) items.push(make('li', '', '没有找到 WebCross，请先启动它'));
  if (!devices.length) items.push(make('li', '', '没有找到麦克风，插上后会自动识别'));
  el('setup').replaceChildren(...items);
  el('setup').hidden = !items.length;
}

async function checkWebCross() {
  clearTimeout(setupTimer);
  try {
    webcrossFound = Boolean((await (await fetch('/api/status')).json()).webcross);
  } catch {
    return;
  }
  renderSetup();
  if (!webcrossFound) setupTimer = setTimeout(checkWebCross, 3000);
}

// ---------- 设置 ----------

// [输入框, 设置项, 清除按钮, 密钥来源, 打码后的密钥, 检测按钮, 检测结果]
const KEY_FIELDS = [
  ['geminiKey', 'geminiApiKey', 'geminiClear', 'geminiKeySource', 'geminiKeyHint', 'geminiCheck', 'geminiResult'],
  ['bosonKey', 'bosonApiKey', 'bosonClear', 'bosonKeySource', 'bosonKeyHint', 'bosonCheck', 'bosonResult'],
];
let closeAfterSave = false;

const chosenProvider = () => document.querySelector('input[name="provider"]:checked')?.value || view.provider;

function keyPlaceholder(from, hint) {
  const shown = hint ? `（${hint}）` : ''; // 例如（bai-…a1b2，40 位）
  if (from === 'saved') return `已保存${shown}`;
  if (from === 'env') return `已从系统环境变量读取${shown}`;
  return '粘贴密钥';
}

function showKeyResult(id, text, tone) {
  const box = el(id);
  box.hidden = !text;
  box.textContent = text || '';
  box.className = `key-result ${tone || ''}`;
}

function showProviderFields() {
  const provider = chosenProvider();
  for (const field of document.querySelectorAll('[data-for]')) field.hidden = field.dataset.for !== provider;
}

function renderSettings(next) {
  view = next;
  const providers = view.providers || {};
  el('providers').replaceChildren(
    ...Object.entries(providers).map(([value, info]) => {
      const label = make('label', 'choice');
      const input = make('input');
      Object.assign(input, { type: 'radio', name: 'provider', value, checked: value === view.provider });
      input.addEventListener('change', showProviderFields);
      label.append(input, make('span', '', info.label));
      return label;
    }),
  );
  showProviderFields();
  el('modelLabel').textContent = providers[view.provider]?.label || '语音模型';
  hasVad = view.provider === 'higgs';
  el('vadLevel').value = view.vadLevel || 'normal';
  el('geminiThinking').value = view.geminiThinking || 'MEDIUM';
  el('higgsThinking').value = view.higgsThinking || 'on';
  el('webcrossPort').value = view.webcrossPort || '';
  showKeyResult('webcrossResult', '');
  gate.margin = { high: -5, low: 5 }[view.vadLevel] || 0;
  bargeIn = view.bargeIn !== false;
  el('bargeIn').checked = bargeIn;
  for (const [fieldId, , clearId, from, hint, , resultId] of KEY_FIELDS) {
    el(fieldId).value = '';
    el(fieldId).placeholder = keyPlaceholder(view[from], view[hint]);
    el(clearId).hidden = view[from] !== 'saved';
    showKeyResult(resultId, '');
  }
  if (view.bosonKeyLooksWrong) {
    showKeyResult('bosonResult', '已保存的密钥不是以 bai- 开头的，可能填成了别的密钥。点“检测密钥”确认一下。', 'warn');
  }
  renderDevices();
}

function openSettings() {
  if (el('settings').open) return;
  el('settings').showModal();
  showWebCrossLink();
}

// 打开设置时写明现在连着没有、走的是哪一种。
async function showWebCrossLink() {
  const link = await fetch('/api/status').then((response) => response.json()).then((status) => status.webcrossLink, () => null);
  if (!el('webcrossResult').hidden) return;
  if (link?.port) showKeyResult('webcrossResult', `已连接，正在用端口 ${link.port}`, 'ok');
  else if (link) showKeyResult('webcrossResult', 'WebSocket 没有连上，现在走 HTTP，照样能用', 'warn');
  else showKeyResult('webcrossResult', '还没有连上 WebCross', 'warn');
}

const portProblem = (text) => (!text || (/^\d{1,5}$/.test(text) && Number(text) >= 1 && Number(text) <= 65535) ? '' : '端口要填 1 到 65535 之间的数字');

el('webcrossPort').addEventListener('input', () => showKeyResult('webcrossResult', portProblem(el('webcrossPort').value.trim())));
el('webcrossCheck').addEventListener('click', async () => {
  const button = el('webcrossCheck');
  button.disabled = true;
  showKeyResult('webcrossResult', '正在检测…', 'warn');
  try {
    const response = await fetch('/api/check-webcross', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ port: el('webcrossPort').value.trim() }),
    });
    const result = await response.json();
    showKeyResult('webcrossResult', result.message, result.ok ? 'ok' : '');
  } catch (err) {
    showKeyResult('webcrossResult', `检测失败：${err.message}`);
  } finally {
    button.disabled = false;
  }
});

function closeSettings() {
  // 没保存就关闭时恢复成当前生效的设置。
  if (view.providers) renderSettings(view);
  el('settings').close();
}

el('settingsToggle').addEventListener('click', openSettings);
el('settingsClose').addEventListener('click', closeSettings);
el('settings').addEventListener('cancel', (event) => {
  event.preventDefault();
  closeSettings();
});
el('settings').addEventListener('click', (event) => {
  if (event.target === el('settings')) closeSettings();
});

el('settingsForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const webcrossPort = el('webcrossPort').value.trim();
  if (portProblem(webcrossPort)) {
    showKeyResult('webcrossResult', portProblem(webcrossPort));
    el('webcrossPort').focus();
    return;
  }
  const patch = {
    provider: chosenProvider(),
    webcrossPort,
    vadLevel: el('vadLevel').value,
    geminiThinking: el('geminiThinking').value,
    higgsThinking: el('higgsThinking').value,
    bargeIn: el('bargeIn').checked,
  };
  for (const [fieldId, key] of KEY_FIELDS) {
    const value = el(fieldId).value.trim();
    if (value) patch[key] = value;
  }
  closeAfterSave = sendJson({ type: 'settings', patch });
});

for (const [fieldId, apiKey, clearId, , , checkId, resultId] of KEY_FIELDS) {
  el(clearId).addEventListener('click', () => sendJson({ type: 'settings', patch: { [apiKey]: '' } }));
  el(checkId).addEventListener('click', async () => {
    const button = el(checkId);
    button.disabled = true;
    const slow = button.dataset.provider === 'higgs';
    showKeyResult(resultId, slow ? '正在检测：先确认密钥，再试着对话一次，最多约 25 秒…' : '正在检测…', 'warn');
    try {
      const response = await fetch('/api/check-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: button.dataset.provider, key: el(fieldId).value.trim() }),
      });
      const result = await response.json();
      showKeyResult(resultId, result.message, result.ok ? 'ok' : '');
    } catch (err) {
      showKeyResult(resultId, `检测失败：${err.message}`);
    } finally {
      button.disabled = false;
    }
  });
}

// ---------- 服务端消息 ----------

socket.addEventListener('open', () => {
  now.ready = true;
  refresh();
});

socket.addEventListener('message', (event) => {
  if (event.data instanceof ArrayBuffer) {
    // 刚打完字、服务端还没换到新任务之前，收到的都是旧任务的内容。
    if (!typedAhead) playAudio(event.data);
    return;
  }
  const message = JSON.parse(event.data);
  switch (message.type) {
    case 'hello':
      renderSettings(message);
      break;
    case 'settings':
      renderSettings(message);
      hideNotice();
      if (closeAfterSave) {
        closeAfterSave = false;
        el('settings').close();
        showNotice('设置已保存', 'info');
      }
      // 设置改变后语音会话已重置，麦克风开着的话重新连接。
      if (micOn) setMic(true);
      break;
    case 'fresh':
      clearTalk();
      if (micOn) setMic(true);
      break;
    case 'webcross':
      showNotice(message.message, message.ok ? 'info' : 'problem');
      checkWebCross();
      break;
    case 'mic':
      if (message.on) now.connecting = false;
      break;
    case 'vad':
      now.hearing = message.state === 'start';
      now.deciding = !now.hearing;
      if (now.hearing) {
        // 用户一开口就闭嘴，不等模型反应。
        stopPlayback();
        hideNotice();
        markHeard(18);
      }
      break;
    case 'task':
      now.replying = false;
      now.task = message.state === 'start';
      if (!now.task) {
        endTurn(message);
        break;
      }
      now.deciding = false;
      if (!(message.source === 'text' && typedAhead)) newTurn();
      typedAhead = false;
      tasks.set(message.id, turn);
      break;
    case 'idle':
      // 刚才那一声是噪音，或者没能开始。
      now.deciding = false;
      typedAhead = false;
      if (message.unclear) {
        now.unclearUntil = performance.now() + 2500;
        setTimeout(refresh, 2550);
      }
      break;
    case 'transcript':
      if (message.role === 'user') {
        if (!hasVad) markHeard(40);
        showUserText(message.text, message.final !== false);
      } else if (!typedAhead) {
        now.replying = true;
        showReply(message.text);
      }
      break;
    case 'responding':
      now.replying = false;
      if (turn) turn.newLine = true;
      break;
    case 'tool':
      if (!typedAhead || message.phase === 'end') showStep(message);
      break;
    case 'latency':
      if (turn) turn.firstMs = message.firstResponseMs;
      break;
    case 'interrupt':
      stopPlayback();
      break;
    case 'notice':
    case 'warning':
    case 'error':
      showNotice(message.message || message.text);
      if (message.type === 'error') {
        now.deciding = false;
        if (micOn) setMic(false);
      }
      break;
    default:
      break;
  }
  refresh();
});

socket.addEventListener('close', () => {
  now.closed = true;
  now.task = false;
  now.deciding = false;
  setMic(false);
});

resetTrace();
refreshDevices();
checkWebCross();
window.addEventListener('focus', checkWebCross);
