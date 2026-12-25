'use strict';

// 运行记录：给 Claude Code、Codex 这类 coding agent 写 WebCross workflow 用。
// 按会话归档，一个会话一个文件夹，在日志旁边的“Web dive 运行记录”里：
//   timeline.jsonl  一行一件事，按发生的顺序：用户的话、模型的步骤、发给 WebCross 的动作和返回、页面事件
//   axtree/         当时读到的页面原文，内容一样的只存一份
//   details/        太长的返回结果
// 会话进行时只记在内存里，停下来以后才写文件；同一个会话接着用，就接着往后写。
// 密码和验证码不写；长号码只记位数。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { actionOf } = require('./webcross-socket');
const { maskNumbers, maskSpoken } = require('./spoken');

// 连接和窗口管理，跟任务本身无关。
const SKIP = /^(?:system|fleet)_/;
const EVENTS = /^(?:Page\.(?:open|close|navigate|loaded|loadFailed|crashed|recovered|dialogOpened|dialogClosed|popupRequested|certificateError)|Download\.(?:started|waiting|stateChanged)|File\.\w+)$/;
const LONG = 4000;
const LONG_NUMBER = /^\+?\d(?:[\s-]?\d){6,}$/;
const STEP_FIELDS = ['error', 'note', 'url', 'title', 'closed', 'moved', 'stale', 'skipped'];

const pad = (n) => String(n).padStart(4, '0');
const two = (n) => String(n).padStart(2, '0');
const hidden = (text) => `<保密，${[...String(text)].length} 个字>`;
const CODE = /验证码|动态码|校验码/;
const CODE_DIGITS = /[0-9〇零幺一二两三四五六七八九](?:[\s,，、-]*[0-9〇零幺一二两三四五六七八九]){3,7}/g;
// 步骤的参数里，这几样是文字，其余是编号和网址。
const WORDS = ['words', 'values', 'which', 'search'];

function newId(at = new Date()) {
  const day = `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}`;
  return `${day}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}-${crypto.randomBytes(3).toString('hex')}`;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

class RunLog {
  // isSecret(编号)：这一格是不是密码或验证码。about()：写在开头的程序版本和模型。
  constructor({ dir = () => process.env.WEB_DIVE_RUN_LOG, isSecret = () => false, about = () => ({}) } = {}) {
    Object.assign(this, { dir, isSecret, about });
    this.jobs = [];
    this.end();
  }

  // 这个会话到此为止，下次开口是新的会话。
  end() {
    this.id = '';
    this.seq = 0;
    this.entries = [];
    this.step = null;
    this.turn = null;
    this.pages = new Set();
    this.urls = new Map();
    this.states = new Map();
    this.trees = new Map();
    this.files = new Map();
    this.secrets = new Set();
    this.numbers = new Set();
  }

  add(type, fields, extra = {}) {
    if (!this.id) return null;
    this.seq += 1;
    const entry = { line: { seq: this.seq, at: new Date().toISOString(), type, ...fields }, ...extra };
    this.entries.push(entry);
    return entry;
  }

  // 用户开口才算会话开始。同一句话分几段说完，合成一条。
  user(task, text, before = '') {
    if (!this.dir()) return;
    if (!this.id) {
      this.id = newId();
      this.add('session', { id: this.id, ...this.about() });
    }
    const said = this.hideSpoken(text, before);
    if (this.turn?.task === task && this.entries.includes(this.turn.entry)) this.turn.entry.line.text = said;
    else this.turn = { task, entry: this.add('user', { text: said }) };
  }

  model(text, { before = '', cut = false } = {}) {
    this.add('model', { text: this.hideSpoken(text, before), ...(cut ? { cut: true } : {}) });
  }

  ended(reason) {
    this.add('end', { reason });
  }

  // 模型的一步，例如“点击 某某”。这一步里发给 WebCross 的动作都带上它的序号。返回做完时要调用的函数。
  begin(tool, args = {}, label = '') {
    const shown = { ...args };
    if (typeof shown.text === 'string') shown.text = this.hideTyped(shown.text, shown.ref);
    for (const name of WORDS) if (shown[name]) shown[name] = Array.isArray(shown[name]) ? shown[name].map(maskNumbers) : maskNumbers(shown[name]);
    const entry = this.add('step', { tool, args: shown, ...(label ? { label: maskNumbers(label) } : {}) }, { open: true });
    if (!entry) return () => {};
    this.step = entry.line.seq;
    return (result = {}) => {
      entry.line.ok = result.ok !== false;
      for (const field of STEP_FIELDS) if (result[field] !== undefined) entry.line[field] = field === 'note' ? maskNumbers(result.note) : result[field];
      entry.open = false;
      this.step = null;
    };
  }

  // 发给 WebCross 的一个动作。返回收到结果时要调用的函数。
  action(tool, args = {}) {
    if (!this.id || SKIP.test(tool)) return null;
    const { pageId } = args;
    const params = { ...args };
    if (typeof params.text === 'string') params.text = this.hideTyped(params.text, params.id || params.selector);
    const url = this.urls.get(pageId);
    const entry = this.add('action', { ...(this.step ? { step: this.step } : {}), action: actionOf(tool), params, ...(url ? { url } : {}) }, { open: true });
    if (args.id) Object.assign(entry, { target: args.id, tree: this.trees.get(pageId) });
    if (pageId) this.pages.add(pageId);
    const started = Date.now();
    return ({ data, err }) => {
      entry.open = false;
      Object.assign(entry.line, { ok: !err, ms: Date.now() - started });
      if (err) entry.line.error = { code: err.code, message: err.message, ...(err.details ? { details: this.hideIn(JSON.stringify(err.details)).slice(0, 1000) } : {}), ...(err.suggestion ? { suggestion: this.hideIn(err.suggestion) } : {}) };
      else this.took(entry, tool, args, data);
    };
  }

  took(entry, tool, { pageId }, data) {
    for (const page of data?.openedPages || []) this.pages.add(page.pageId);
    if (tool === 'page_create' && data?.pageId) this.pages.add(data.pageId);
    if (tool === 'page_get_state') {
      if (data?.url) this.urls.set(pageId, data.url);
      // 等页面加载时会反复问，没有变化就不记。
      const state = JSON.stringify([data?.status, data?.url, data?.title]);
      entry.drop = this.states.get(pageId) === state;
      this.states.set(pageId, state);
    }
    const file = data?.artifact?.path;
    if (!file) {
      entry.line.result = data;
      return;
    }
    // WebCross 的文件过一阵会删，当场读出来。
    const { artifact, ...rest } = data;
    entry.line.result = rest;
    if (tool !== 'dom_get_ax_tree') {
      entry.long = readText(file);
      return;
    }
    entry.page = { raw: readText(file), version: data.version || '' };
    this.trees.set(pageId, entry.page);
  }

  event(name, payload = {}) {
    // 不知道是哪一页的（例如下载），只在正做着一步的时候记。
    if (!this.id || !EVENTS.test(name) || !(payload.pageId || this.step)) return;
    if (payload.pageId && payload.url && /^Page\.(?:loaded|navigate)$/.test(name)) this.urls.set(payload.pageId, payload.url);
    this.add('event', { event: name, payload }, { event: true });
  }

  // ---------- 遮住密码、验证码和长号码 ----------

  hideTyped(text, ref) {
    if (!this.isSecret(ref)) {
      if (LONG_NUMBER.test(text)) this.numbers.add(text);
      return maskNumbers(text);
    }
    if (text.length >= 4) this.secrets.add(text);
    return hidden(text);
  }

  // 一长串文字里夹着的密码和号码。
  hideIn(text) {
    const plain = [...this.secrets].reduce((all, secret) => all.replaceAll(secret, hidden(secret)), text);
    return [...this.numbers].reduce((all, number) => all.replaceAll(number, maskNumbers(number)), plain);
  }

  hideSpoken(text, before) {
    const said = maskSpoken(text, before);
    return CODE.test(`${before} ${text}`) ? said.replace(CODE_DIGITS, (run) => hidden(run.replace(/[\s,，、-]/g, ''))) : said;
  }

  // 写成 JSON，顺便再遮一遍：结果里带回来的密码、输入框里的长号码。
  toJson(value, indent) {
    return JSON.stringify(value, (key, item) => {
      if (typeof item !== 'string') return item;
      if (this.secrets.has(item)) return hidden(item);
      if (key === 'value' || this.numbers.has(item)) return maskNumbers(item);
      return key === 'text' ? [...this.secrets].reduce((text, secret) => text.replaceAll(secret, hidden(secret)), item) : item;
    }, indent);
  }

  // 页面原文引号里的内容：填过的密码遮掉，输入框里的长号码只记位数。其余是页面原文，不改。
  // 输入框里的号码，网页常在旁边再显示一份，也要遮。
  hideQuoted(text) {
    for (const [, value] of text.matchAll(/\bvalue="([^"\\]*)"/g)) if (LONG_NUMBER.test(value)) this.numbers.add(value);
    return text.replace(/(\bvalue=)?"((?:[^"\\]|\\.)*)"/g, (all, value = '', inside) => {
      if (this.secrets.has(inside)) return `${value}"${hidden(inside)}"`;
      return value || this.numbers.has(inside) ? `${value}"${maskNumbers(inside)}"` : all;
    });
  }

  // ---------- 会话停下来以后写文件 ----------

  // 还没做完的那一步先留着，下次再写。last：程序要关了，全部写完。
  save({ last = false } = {}) {
    const root = this.dir();
    let count = this.entries.findIndex((entry) => entry.open);
    if (count < 0 || last) count = this.entries.length;
    // 只有开头那一行，还没有内容。
    if (!root || !this.entries.slice(0, count).some(({ line }) => line.type !== 'session')) return last ? this.drain() : null;
    const folder = path.join(root, this.id);
    const ready = this.entries.splice(0, count);
    const lines = [];
    for (const entry of ready) {
      const { line } = entry;
      if (entry.drop || (entry.event && !this.ours(line.payload))) continue;
      if (entry.open) line.unfinished = true;
      if (entry.page) line.file = this.keepTree(folder, entry.page, line.seq);
      if (entry.long) line.file = this.keepLong(folder, this.hideQuoted(entry.long), `${pad(line.seq)}.txt`);
      if (entry.target) this.pointAt(line, entry);
      if (line.result && this.toJson(line.result).length > LONG) {
        line.file = this.keepLong(folder, this.toJson(line.result, 1), `${pad(line.seq)}.json`);
        delete line.result;
      }
      lines.push(this.toJson(line));
    }
    this.jobs.push({ file: path.join(folder, 'timeline.jsonl'), text: `${lines.join('\n')}\n`, append: true });
    if (last) this.drain();
    else this.write();
    return { folder, lines: lines.length };
  }

  // 用户自己开着的其他网页，不记。
  ours(payload) {
    return !payload.pageId || this.pages.has(payload.pageId);
  }

  keepTree(folder, page, seq) {
    page.text ??= this.hideQuoted(page.raw);
    // 第一行是读取时间等信息，每次都不同，比较时不算。
    const key = crypto.createHash('sha1').update(page.text.replace(/^# meta .*\n/, '')).digest('hex');
    page.file = this.files.get(key);
    if (!page.file) {
      page.file = `axtree/${pad(seq)}${page.version ? `-${page.version}` : ''}.txt`;
      this.files.set(key, page.file);
      this.jobs.push({ file: path.join(folder, page.file), text: page.text });
    }
    return page.file;
  }

  keepLong(folder, text, name) {
    this.jobs.push({ file: path.join(folder, 'details', name), text });
    return `details/${name}`;
  }

  // 点的是哪一行：编号下次会变，原文才认得出来。
  pointAt(line, { target, tree }) {
    if (!tree?.file) return;
    const rows = tree.text.split('\n');
    const at = rows.findIndex((row) => row.includes(`[${target}]`));
    if (at >= 0) line.target = { file: tree.file, line: at + 1, raw: rows[at].trim() };
  }

  // 一个接一个写，不影响使用；写不了就算了。
  async write() {
    if (this.writing) return;
    this.writing = true;
    while (this.jobs.length) {
      const { file, text, append } = this.jobs.shift();
      await fs.promises.mkdir(path.dirname(file), { recursive: true }).then(() => fs.promises[append ? 'appendFile' : 'writeFile'](file, text)).catch(() => {});
    }
    this.writing = false;
  }

  drain() {
    for (const { file, text, append } of this.jobs.splice(0)) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs[append ? 'appendFileSync' : 'writeFileSync'](file, text);
      } catch {
        // 写不了不影响关闭
      }
    }
    return null;
  }
}

module.exports = { RunLog };
