'use strict';

// 操作 WebCross 里的网页。动作做完马上返回，不回头检查：用户看得到画面，不对会直接说。

const fs = require('node:fs');
const { WebCrossClient, WebCrossError } = require('./webcross');
const { savePage } = require('./pagelog');
const { PageView, SLICE_CHARS } = require('./page');
const { NEWS, clean, explain, outcome } = require('./receipt');

const FLEET_NAME = '语音演示';
// 读到的内容少于这么多行，多半是页面还没加载完，再读一次。
const FEW_LINES = 5;
// 点击之后网页要过一小会儿才开始跳转。刚点完就读，会读到旧页面。
const SETTLE_MS = 500;
// 有的网页内容早就出来了，却一直算“加载中”。等这么久就先读读看，读不了再接着等。
const PATIENCE_MS = 1500;
const LOAD_LIMIT_MS = 8000;
const STALE_NODE = /no longer current|stale|detached|(?:target|node)[^.]*(?:not found|no longer|expired)/i;
const COVERED = /occluded|covered|obscured|intercept/i;
// 点下去以后页面跳走了，WebCross 来不及确认，就报这个错。其实已经点到了。
const LEFT_PAGE = /renderer-lost|input-host-destroyed/i;
// 填完字，候选列表要过一小会儿才出来。
const CANDIDATES_MS = 200;
// 会出候选的是城市、车站、人名这类短词。号码、邮箱、网址、日期不用等。
const MAY_SUGGEST = /^(?=.*\p{L})[^\d@:/\n]{1,20}$/u;
const NODE_ID = /^n_[0-9a-f]{16}(?:[0-9a-f]{16})?$/;
// 没来得及告诉模型的通知，最多留这么多条。
const NEWS_LIMIT = 12;
// 核对通知是不是自己这个窗口的，最多等这么久。
const NEWS_WAIT_MS = 800;

// 模型有时会把方括号、引号也抄进来。
const bare = (ref) => String(ref ?? '').trim().replace(/^[[("'#]+|[\])"']+$/g, '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hostOf = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

// 写明是哪个网址打不开，模型才看得出是不是自己写错了。WebCross 说了原因就带上。
const because = (failure) => {
  const why = [failure?.kind, failure?.code, failure?.message].filter(Boolean).join(' ');
  return why ? `（${why}）` : '';
};
const cantOpen = (url, failure) => `打不开 ${url || '这个网页'}，网络不通或网址不对${because(failure)}`;
// 输入框那一行里的 value 是填之前的，填完再给会像没填进去。
const withoutValue = (line) => line.replace(/(?<=[{,])value="(?:[^"\\]|\\.)*",?/g, '').replace(/,(?=\})/g, '').replace(/ (?:state|attrs)\{\}/g, '');

// 网页弹出了对话框：写明内容、种类和怎么回应。
const dialogFacts = ({ message, type, defaultValue }) => ({
  dialog: message || '',
  ...(type ? { dialog_type: type } : {}),
  ...(defaultValue ? { default_value: defaultValue } : {}),
  note: /^file|^directory/.test(type || '') ? '网页弹出了选文件的窗口：用 page_handle_dialog，在 files 里写文件路径；不需要就取消' : '网页弹出了对话框：按 Enter 确定，按 Escape 取消',
});

class Browser {
  constructor({ client = new WebCrossClient(), fleetName = FLEET_NAME } = {}) {
    this.client = client;
    this.fleetName = fleetName;
    this.fleetId = null;
    this.pageId = null;
    // 给模型看过的编号，各是哪个标签页的。
    this.known = new Map();
    this.view = null;
    this.choosers = new Set(); // 出过候选的输入框
    // 上次取的全文，接着看后面几段时不用重新取。
    this.full = null;
    this.lastSeenUrl = null;
    this.sparseUrl = null;
    this.slowUrl = null;
    this.actedAt = 0;
    this.actingAt = 0;
    // 新标签页是从哪个标签页打开的：新的 → 原来的。
    this.openers = new Map();
    this.dialog = null;
    this.dialogType = '';
    // 各标签页还开着的对话框。
    this.dialogs = new Map();
    // WebCross 主动说的、还没告诉模型的事；told 是模型已经知道的，不重复说。
    this.unread = [];
    this.told = new Set();
    // 自己这个窗口里的标签页，和它们的标题。
    this.mine = new Set();
    this.names = new Map();
    // 正在离开的网址：返回、前进已经发出，还没确认换过去。
    this.leaving = null;
    // WebCross 的下载编号很长，模型抄不对，换成 d1 这样的短编号。
    this.ids = new Map();
    // WebCross 主动送来的通知：各标签页最近一次加载完、换成新页面的时间。
    this.loadedAt = new Map();
    this.movedAt = new Map();
    this.wakers = new Set();
    client.on?.('event', (name, payload) => this.heard(name, payload));
  }

  heard(name, payload = {}) {
    const { pageId, inPage } = payload;
    if (pageId && (payload.title || payload.url)) this.names.set(pageId, payload.title || payload.url);
    if (/^Page\.dialog/.test(name)) this.heardDialog(name, payload);
    // 还没有自己的窗口时，说的都是用户自己开的网页。
    if (this.fleetId && NEWS.test(name)) this.unread = [...this.unread, { name, payload }].slice(-NEWS_LIMIT);
    if (!pageId) return;
    if (/^Page\.(?:loaded|loadFailed|crashed)$/.test(name)) this.loadedAt.set(pageId, Date.now());
    else if (name === 'Page.navigate' && inPage === false) this.movedAt.set(pageId, Date.now());
    else return;
    for (const wake of this.wakers) wake();
  }

  // 对话框可能在动作做完以后才弹出来，也可能被用户自己关掉。
  heardDialog(name, { pageId, dialog, dialogId }) {
    const id = dialogId || dialog?.id;
    if (!pageId || !id) return;
    if (name === 'Page.dialogOpened') {
      if (this.told.has(`closed ${id}`)) return;
      this.dialogs.set(pageId, { ...dialog, id });
    } else {
      this.told.add(`closed ${id}`);
      if (this.dialogs.get(pageId)?.id === id) this.dialogs.delete(pageId);
      if (this.dialog === id) this.dialog = null;
    }
    if (pageId === this.pageId && this.dialogs.has(pageId)) this.facing(this.dialogs.get(pageId));
  }

  facing(dialog) {
    this.dialog = dialog?.id || null;
    this.dialogType = dialog?.type || '';
  }

  // 上一步之后 WebCross 主动说的事，跟着这一步的结果交给模型。
  async news() {
    const heard = this.unread.splice(0);
    if (!heard.length || !this.fleetId) return [];
    const unsure = heard.some(({ payload }) => payload.pageId && !payload.fleetId && !this.mine.has(payload.pageId));
    if (unsure) await Promise.race([this.listTabs().catch(() => null), sleep(NEWS_WAIT_MS)]);
    return heard.map((item) => this.newsOf(item)).filter(Boolean);
  }

  newsOf({ name, payload }) {
    const { pageId, fleetId, downloadId, dialog, ...rest } = payload;
    const facts = clean(rest);
    const said = typeof facts === 'string' ? { info: facts } : facts;
    if (fleetId ? fleetId !== this.fleetId : pageId ? !this.mine.has(pageId) : !downloadId) return null;
    const current = pageId === this.pageId;
    const about = pageId && !rest.url && !rest.title && this.names.get(pageId) ? { tab: this.names.get(pageId) } : {};
    if (name === 'Page.open') {
      // 自己开的、点开以后已经换过去的，模型都知道了。
      if (current || this.told.has(`open ${pageId}`)) return null;
      return { event: name, ...said, note: '开了一个新标签页，现在操作的还是原来那一页' };
    }
    if (name === 'Page.close' && this.told.has(`close ${pageId}`)) return null;
    if (name === 'Page.dialogOpened') {
      const id = payload.dialogId || dialog?.id;
      if (this.told.has(`open ${id}`) || this.told.has(`closed ${id}`)) return null;
      return { event: name, ...(current ? {} : about), ...dialogFacts(dialog || rest) };
    }
    return { event: name, ...(downloadId ? { id: this.short('d', downloadId) } : {}), ...about, ...(current ? { current } : {}), ...said };
  }

  // 等一会儿；页面有动静就提前结束。
  pause(ms) {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.wakers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.wakers.add(wake);
    });
  }

  async ensureFleet() {
    // 重新连接以后身份换了，窗口按名字重新找一次。
    if (this.fleetId && this.fleetAgent === this.client.agentId) return this.fleetId;
    const listed = await this.client.call('fleet_list', {});
    const fleets = listed?.fleets || listed?.items || (Array.isArray(listed) ? listed : []);
    const existing = fleets.find((fleet) => fleet.name === this.fleetName);
    this.fleetId = existing?.fleetId || (await this.client.call('fleet_create', { name: this.fleetName, tags: ['voice-demo'] })).fleetId;
    this.fleetAgent = this.client.agentId;
    return this.fleetId;
  }

  // 程序打开时先叫醒 WebCross：它闲久了，头一次回应可能要等很久。只查一下列表，不开窗口。
  async warmUp() {
    const started = Date.now();
    await this.client.call('fleet_list', {});
    return Date.now() - started;
  }

  async ensurePage() {
    if (this.pageId) return this.pageId;
    return this.openTab();
  }

  async withPage(action) {
    const pageId = await this.ensurePage();
    try {
      return await action(pageId);
    } catch (err) {
      const gone = err instanceof WebCrossError && /page/i.test(err.message) && /not found|closed|unknown|invalid/i.test(err.message);
      if (!gone || this.pageId !== pageId) throw err;
      this.pageId = this.openers.get(pageId) || null;
      this.openers.delete(pageId);
      this.view = null;
      return action(await this.ensurePage());
    }
  }

  async state() {
    return this.withPage((pageId) => this.client.call('page_get_state', { pageId, purpose: '确认页面当前状态' }));
  }

  bringToFront(pageId) {
    return this.client.call('page_switch_to', { pageId, purpose: '把正在操作的页面切到前台' }).catch(() => null);
  }

  // since 之后收到过“加载完”的通知，看一眼状态就够了；没有通知就每隔一会儿看一次，连着两次都好才算。
  async waitReady(pageId, previousUrl, timeoutMs = 5000, since = Date.now()) {
    const started = Date.now();
    let stable = 0;
    let last = null;
    while (Date.now() - started < timeoutMs) {
      const state = await this.client.call('page_get_state', { pageId, purpose: '确认页面是否加载完成' }).catch(() => null);
      if (state) {
        last = state;
        if (state.status === 'failed' || state.status === 'crashed') return state;
        const changed = state.url && state.url !== previousUrl;
        if (state.status === 'ready' && changed && state.url !== 'about:blank' && this.loadedAt.get(pageId) >= since) return state;
        if (state.status === 'ready' && (changed || Date.now() - started > 800)) {
          stable += 1;
          if (stable >= 2) return state;
        } else {
          stable = 0;
        }
      }
      await this.pause(120);
    }
    return last;
  }

  // ---------- 看页面 ----------

  async observe() {
    const rest = () => this.actedAt + SETTLE_MS - Date.now();
    // 已经换成新页面了，就不会再读到旧的，不用等满。
    while (rest() > 0 && !(this.movedAt.get(this.pageId) >= this.actingAt)) await this.pause(rest());
    let state = await this.state();
    // 刚返回或前进过，网址却还没变：等它真的换过去，免得读到旧页面。
    if (this.leaving && state.url === this.leaving) state = (await this.waitReady(this.pageId, this.leaving)) || state;
    this.leaving = null;
    const started = Date.now();
    let view = null;
    const few = () => view.count() < FEW_LINES;
    for (;;) {
      if (state.status && state.status !== 'ready') {
        // 同一个网址已经读到过内容，就不用再等它加载完。
        const patience = this.slowUrl === state.url ? 0 : PATIENCE_MS;
        if (patience) state = (await this.waitReady(await this.ensurePage(), null, patience)) || state;
      }
      if (state.status === 'failed' || state.status === 'crashed') {
        throw new Error(state.failure?.kind === 'network' ? cantOpen(state.url, state.failure) : `网页打不开或已经崩溃${because(state.failure)}，重新打开试试`);
      }
      const loading = Boolean(state.status) && state.status !== 'ready';
      const last = !loading || Date.now() - started > LOAD_LIMIT_MS;
      try {
        view = await this.capture(state);
        if (loading && !few()) this.slowUrl = state.url;
        if (last || !few()) break;
      } catch (err) {
        if (last) throw err;
      }
      this.slowUrl = null;
      state = (await this.state().catch(() => null)) || state;
    }
    // 有的页面内容本来就少，同一个网址只为此多等一次；一直在加载的页面不用再等。
    if ((view.pending && this.slowUrl !== state.url) || (few() && this.sparseUrl !== state.url)) {
      await sleep(700);
      view = await this.capture(state);
      this.sparseUrl = few() ? state.url : null;
    }
    this.view = view;
    this.seenAt = Date.now();
    this.lastSeenUrl = view.url;
    return view;
  }

  async capture(state) {
    const tree = await this.withPage((pageId) => this.client.call('dom_get_ax_tree', { pageId, purpose: '读取页面内容和可以操作的元素' }));
    const file = tree?.artifact?.path;
    if (!file || !fs.existsSync(file)) throw new Error('WebCross 没有给出页面内容，请再读一次');
    const raw = fs.readFileSync(file, 'utf8');
    const view = new PageView(raw, { pageId: this.pageId, url: state.url || '', title: state.title || '' });
    view.version = tree.version || /^# meta .*\bversion=(v_\w+)/.exec(raw)?.[1] || '';
    for (const { id } of view.nodes) this.known.set(id, this.pageId);
    // WebCross 说这次没读全时，把它写的原因留着。
    if (tree.completeness && tree.completeness !== 'complete') view.incomplete = clean(tree.limitations) || tree.completeness;
    view.pending = tree.freshness === 'pending' || tree.pendingChanges === true;
    return view;
  }

  // DOM.getDetails：新版 WebCross 直接返回结果，旧版写在文件里。
  async details(query) {
    const data = await this.withPage((pageId) => this.client.call('dom_get_details', { pageId, query, purpose: '读取完整的文字内容' }));
    if (Array.isArray(data?.details)) return data.details.map((item, i) => ({ ...item, index: item.index ?? i }));
    const file = data?.artifact?.path;
    if (!file || !fs.existsSync(file)) return [];
    const found = [];
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const match = /^detail index=(\d+) ok=(true|false).*? view=\w+ value=(.*)$/.exec(line);
      if (!match) continue;
      try {
        found.push({ index: Number(match[1]), ok: match[2] === 'true', value: JSON.parse(match[3]) });
      } catch {
        // 这一条读不出来就跳过
      }
    }
    return found;
  }

  // 接着看后面几片时，页面没有动过就不重新读，免得内容错位。
  async look(part) {
    if (!(part > 1 && this.view?.pageId === this.pageId && this.seenAt > this.actedAt)) await this.observe();
    return this.view;
  }

  // 没读全，或者页面还在变：WebCross 说了，就让模型也知道。
  gaps({ incomplete, pending }) {
    return { ...(incomplete ? { incomplete } : {}), ...(pending ? { still_changing: true } : {}) };
  }

  // 原文的某一片。
  async read(part = 1) {
    const view = await this.look(part);
    const { url, title, raw } = view;
    const { text, part: shown, parts, range } = view.slice(part);
    savePage({ url, title, shown: text, part: shown, parts, raw });
    const result = { title, url, slice: range, page: text, ...this.gaps(view) };
    if (!view.count()) result.note = '页面上没有读到内容，可能还在加载。过一会儿再读一次；还是没有就如实告诉用户';
    return result;
  }

  // 在整份原文里找，只把找到的那几行交给模型。每次都重新读页面，不会拿旧内容去找。
  async find({ words, roles, before, after, part = 1 }) {
    const view = await this.look(part);
    const { url, title, raw } = view;
    const { text, found, missing, part: shown, parts } = view.find({ words, roles, before, after, part });
    savePage({ url, title, shown: `查找：${[...words, ...roles].join('、')}（前 ${before} 行，后 ${after} 行）\n${text}`, part: shown, parts, raw });
    const result = { ...(found ? { found } : {}), matches: text, ...this.gaps(view) };
    if (parts > 1) result.more = `内容太多，这是第 ${shown} 段，共 ${parts} 段。用 part 看下一段，或者把词写得更准、少要几行`;
    if (missing.length) result.missing = `没有找到${missing.join('、')}。换个短一点的词，或者用 role 列出一类元素`;
    return result;
  }

  // 几个元素的全文，一字不改。原文里被截断的那几项（名称、网址），从 WebCross 存下的完整内容里取；
  // 元素里显示的全部文字（例如一整篇文章）另外取。
  async readFull(refs, part = 1) {
    const targets = refs.map((ref) => this.target(ref));
    const key = refs.join();
    if (!(part > 1 && this.full?.key === key && this.full.at > this.actedAt)) {
      const nodes = targets.map(({ id }) => this.view?.byId.get(id));
      const version = this.view?.version;
      const cut = targets.map((_, i) => i).filter((i) => version && nodes[i]?.cut.length);
      // 一段文字（staticText）自己不能查询，被截断的部分已经在 cut 里取了。
      const live = targets.map((_, i) => i).filter((i) => !cut.includes(i) || nodes[i].flags.includes('targetable'));
      const failed = (err) => ({ error: `${err.message || err}` });
      const [texts, saved] = await Promise.all([
        live.length ? this.details({ view: 'text', textMode: 'rendered', targets: live.map((i) => targets[i]) }).catch(failed) : [],
        cut.length ? this.onPage('dom_get_details', { version, nodeIds: cut.map((i) => targets[i].id) }, '读取被截断的完整内容').then((data) => data?.details || []).catch(failed) : [],
      ]);
      if (texts.error && (saved.error || !cut.length)) throw new Error(texts.error);
      const found = targets.map(() => []);
      const why = (item) => `取不到：${[item.error?.code, item.error?.message].filter(Boolean).join(': ')}`;
      if (!texts.error) for (const item of texts) found[live[item.index]]?.push(item.ok ? String((typeof item.value === 'string' ? item.value : item.value?.text) ?? '') : why(item));
      if (!saved.error) for (const [k, item] of saved.entries()) {
        const i = cut[item.index ?? k];
        if (!item.ok) found[i].push(why(item));
        else for (const field of nodes[i].cut) {
          const [name, inner] = field.replace(/^\//, '').split('/');
          const value = inner ? item.node?.[name === 'attrs' ? 'attributes' : name]?.[inner] : item.node?.[name];
          // 名称和文字常常是同一句，不重复给。
          if (value !== undefined && !found[i].some((text) => text.includes(value))) found[i].push(inner ? `${inner}: ${value}` : String(value));
        }
      }
      this.full = { key, at: Date.now(), text: found.map((texts, i) => (refs.length > 1 ? `== ${targets[i].id || targets[i].selector}\n` : '') + texts.filter(Boolean).join('\n')).join('\n') };
    }
    const { text } = this.full;
    const parts = Math.max(1, Math.ceil(text.length / SLICE_CHARS));
    const shown = Math.min(Math.max(1, Math.floor(part) || 1), parts);
    const result = { page: text.slice((shown - 1) * SLICE_CHARS, shown * SLICE_CHARS) };
    if (parts > 1) result.slice = `第 ${shown} 段，共 ${parts} 段`;
    if (!text.trim()) result.note = '这里面没有文字';
    return result;
  }

  // ---------- 动手 ----------

  nodeOf(ref) {
    return this.view?.byId.get(bare(ref)) || null;
  }

  // 模型给的编号（n_…）或选择器（css=...）→ WebCross 的 { id } 或 { selector }。
  target(ref) {
    const text = String(ref ?? '').trim();
    const css = /^css=(.+)$/s.exec(text);
    if (css) return { selector: css[1] };
    const id = bare(text);
    const pageId = this.known.get(id);
    // 没给过它的编号，不拿去试：抄错一位，可能正好点到别的东西。
    if (!NODE_ID.test(id) || !pageId) throw new Error(`编号抄错了：读到的页面里没有 ${id || '空的编号'}。用 find 重新找，把 n_ 开头的编号整个抄下来`);
    if (this.pageId && pageId !== this.pageId) throw new Error('这是另一个标签页里的编号，用 find 在现在的页面里重新找');
    return { id };
  }

  short(kind, id) {
    if (!id) return undefined;
    for (const [name, known] of this.ids) if (known === id) return name;
    const name = `${kind}${this.ids.size + 1}`;
    this.ids.set(name, id);
    return name;
  }

  long(name) {
    if (!name) return undefined;
    return this.ids.get(String(name).trim()) || String(name).trim();
  }

  // 只读、或者不会让页面跳转的操作。
  onPage(tool, args, purpose) {
    return this.withPage((pageId) => this.client.call(tool, { pageId, ...args, purpose }));
  }

  async onFleet(tool, args, purpose) {
    return this.client.call(tool, { fleetId: await this.ensureFleet(), ...args, purpose });
  }

  async act(run) {
    let result;
    this.actingAt = Date.now();
    try {
      result = await this.withPage(run);
    } catch (err) {
      const why = `${err.code || ''} ${err.message || ''}`;
      if (LEFT_PAGE.test(why)) return this.leftPage(err);
      if (!STALE_NODE.test(why)) throw err;
      return { ok: false, stale: true, error: '页面变了，这个编号已经失效，没有执行。用 find 重新找' };
    } finally {
      this.actedAt = Date.now();
    }
    const dialog = result?.dialog || result?.blockingInteractions?.dialogs?.[0];
    if (dialog) {
      this.facing(dialog);
      this.dialog = dialog.id || true;
      if (dialog.id) this.told.add(`open ${dialog.id}`);
      return { ok: true, ...dialogFacts(dialog) };
    }
    const opened = result?.openedPages?.[0];
    if (opened?.pageId) {
      // 开在了新标签页里：之后都在新的那一页上操作。
      this.openers.set(opened.pageId, this.pageId);
      for (const page of result.openedPages) this.owns(page.pageId);
      this.pageId = opened.pageId;
      this.view = null;
      this.bringToFront(opened.pageId);
      return { ...outcome(result), new_tab: result.openedPages.map((page) => page.title || page.url || '空白页').join('\n'), note: '开了新标签页，现在操作的是它。原来那一页的编号在这里不能用' };
    }
    return outcome(result);
  }

  // 自己开的标签页，模型已经知道了。
  owns(pageId) {
    this.mine.add(pageId);
    this.told.add(`open ${pageId}`);
  }

  // 操作的时候页面跳走了：说清楚已经做了，免得模型以为没成，又点一次或者去刷新。
  async leftPage(err) {
    const before = this.view?.pageId === this.pageId ? this.view.url : this.lastSeenUrl;
    const state = await this.waitReady(this.pageId, before, PATIENCE_MS, this.actingAt);
    if (state?.status === 'failed' || state?.status === 'crashed') throw err;
    const url = state?.url || '';
    if (url) this.lastSeenUrl = url;
    const changed = Boolean(url && before && url !== before);
    return { ok: true, moved: true, ...(url ? { url, title: state.title || '' } : {}), note: `${changed ? '已经做了，页面换成了新的' : '已经做了，页面正在重新加载'}。不要重复做。之前的编号都失效了，用 find 重新找` };
  }

  // 新建标签页，之后都在它上面操作。网址直接交给新标签页打开，返回时才能回到原来那一页。
  async openTab(url) {
    const opener = this.pageId;
    const { pageId } = await this.client.call('page_create', { fleetId: await this.ensureFleet(), ...(url ? { url } : {}) });
    if (opener) this.openers.set(pageId, opener);
    this.owns(pageId);
    this.pageId = pageId;
    this.view = null;
    return pageId;
  }

  async open(url, { newTab = false } = {}) {
    const started = Date.now();
    let before = null;
    let pageId;
    if (newTab) {
      pageId = await this.openTab(url);
      if (!url) {
        await this.bringToFront(pageId);
        return { url: 'about:blank', note: '空白的新标签页已经打开' };
      }
    } else {
      pageId = await this.ensurePage();
      before = (await this.state().catch(() => null))?.url || null;
      await this.client.call('page_navigate', { pageId, url, purpose: `打开网页 ${hostOf(url)}` });
    }
    const [state] = await Promise.all([this.waitReady(pageId, before, PATIENCE_MS * 2, started), this.bringToFront(pageId)]);
    if (state?.status === 'failed' || state?.status === 'crashed') throw new Error(cantOpen(url, state.failure));
    this.lastSeenUrl = state?.url || url;
    // 等了几秒还没出来，不能说已经打开。
    const loading = state?.status !== 'ready';
    return { url: this.lastSeenUrl, title: state?.title || '', loadMs: Date.now() - started, ...(loading ? { note: '还在加载' } : {}) };
  }

  async click(ref, { count = 1 } = {}) {
    const target = this.target(ref);
    try {
      return await this.act((pageId) => this.client.call('input_click', { pageId, ...target, clickCount: count, force: false, purpose: '点击页面元素' }));
    } catch (err) {
      if (!COVERED.test(`${err.code || ''} ${err.message || ''}`)) throw err;
      return this.covered(target, err);
    }
  }

  // 现在的页面，不等它稳定。只在刚操作完、要马上看一眼时用。
  async glance() {
    const { url = this.lastSeenUrl, title = '' } = this.view || {};
    this.view = await this.capture({ url, title });
    this.seenAt = Date.now();
    return this.view;
  }

  // 页面现在的样子，交接时用。读不到就用上一次看到的。
  async snapshot() {
    const view = await this.glance().catch(() => this.view);
    return view ? { url: view.url, title: view.title, ...view.onScreen() } : null;
  }

  // 被挡住了，没有点到：把挡在上面的那一块原样给模型，它才知道接下来该填里面的，还是先关掉。
  async covered(target, err) {
    const result = explain(err);
    const view = await this.glance().catch(() => null);
    const cover = view?.coverOf(view.byId.get(target.id));
    if (!cover) return result;
    const { text, rest } = view.block(cover.roots);
    savePage({ url: view.url, title: view.title, shown: `挡住了点击：${cover.title}\n${text}`, part: 1, parts: 1, raw: view.raw });
    return { ...result, covered_by: text, ...(rest ? { more: `这一块还有 ${rest} 行，用 find 查` } : {}) };
  }

  // 先点一下输入框再填。WebCross 只在点击时检查有没有被挡住，直接填会填进弹窗后面的框里，还显示成功。
  async type(ref, text, { clear = true, submit = false } = {}) {
    const target = this.target(ref);
    const field = this.view?.byId.get(target.id);
    const line = this.view?.line(field);
    const suggests = Boolean(field && clear && MAY_SUGGEST.test(text) && !/area/i.test(field.role) && !this.view.isSearch(field) && !this.view.isPassword(field));
    const before = new Set(suggests ? this.view.nodes.filter((node) => !node.hidden).map(({ id }) => id) : []);
    const clicked = await this.click(ref);
    if (!clicked.ok || clicked.dialog) return clicked;
    if (clicked.moved) return { ok: false, stale: true, error: '点输入框的时候页面换了，没有填。用 find 重新找' };
    const enter = () => this.act((pageId) => this.client.call('input_press', { pageId, key: 'Enter', purpose: '按回车提交输入' }));
    const seen = this.view;
    let typed = {};
    let result = await this.act(async (pageId) => {
      // 刚才那一下可能点在已有文字的中间，接着写之前先把光标移到末尾。
      if (!clear) await this.client.call('input_press', { pageId, key: 'End', modifiers: ['Control'], purpose: '把光标移到末尾' });
      typed = await this.client.call('input_type', { pageId, ...target, text, clear, delayMs: 0, purpose: '在输入框里填写文字' });
      return typed;
    });
    if (!result.ok || result.dialog || result.moved) return result;
    const found = suggests ? await this.suggested(target.id, text, before).catch(() => null) : null;
    // WebCross 说填进去了几个字；和要填的不一样时，写明实际填的。填完又读过页面的，给现在那一行。
    const now = this.view !== seen && this.view?.byId.get(target.id);
    const into = now ? this.view.line(now) : line && withoutValue(line);
    const filled = {
      ...(typed?.length >= 0 ? { typed_chars: typed.length } : {}),
      ...(typeof typed?.typed === 'string' && typed.typed !== text && !(field && seen.isPassword(field)) ? { typed: typed.typed } : {}),
      ...(into ? { into } : {}),
    };
    // 有一模一样的候选就不按回车：回车选中的是列表里的第一个，不一定是它（深圳变成了北京北）。
    if (submit && !found?.exact) result = await enter();
    // 说清楚填到了哪一行，模型才不会把搜索框说成登录框。
    return { ...result, ...(result.ok ? filled : {}), ...(result.ok && !result.moved && found && !(submit && !found.exact) ? found.result : {}) };
  }

  // 边填边出候选的输入框（车站、城市），字填进去不算选上，要点中候选才行。把候选那几行原样给模型。
  async suggested(id, text, before) {
    const look = async () => {
      await sleep(CANDIDATES_MS);
      const view = await this.glance();
      return view.candidates(view.byId.get(id), text, before);
    };
    let found = await look();
    // 有列表，里面却没有这个词：网站在等按键才筛选。按一下不改变内容的 End，让它筛一次。
    // 这一格出过候选，这次改了字却没出来，也一样：光标本来就在里面，网站没有重新弹。
    if (found ? !found.length : this.choosers.has(id)) {
      await this.act((pageId) => this.client.call('input_press', { pageId, key: 'End', purpose: '让候选列表按填的字筛选' }));
      // 一个都对不上时，有的网站会把列表整个收起来。
      found = (await look()) || [];
    }
    if (!found) return null;
    this.choosers.add(id);
    const { view } = this;
    const lines = found.map(({ item }) => view.block([item]).text).join('\n');
    savePage({ url: view.url, title: view.title, shown: `填了“${text}”以后的候选\n${lines}`, part: 1, parts: 1, raw: view.raw });
    if (!found.length) return { exact: false, result: { candidates: '', note: `候选里没有“${text}”，还没选上。用 find 看有哪些，或者换个写法再填` } };
    return { exact: found.some((item) => item.exact), result: { candidates: lines, note: '字填进去了，但还没选上：点中下面候选里的一个才算' } };
  }

  // 关弹窗：点它自己的关闭按钮。Escape 常常把下面那层也一起关掉（小红书的登录和笔记就是这样），只在实在没有按钮时才用。
  async closePopup(which = '', { retry = true } = {}) {
    await this.observe();
    const { view } = this;
    const { url, title, raw } = view;
    const name = (layer) => layer.title || '弹窗';
    const picked = view.popups().pickLayer(which);
    savePage({ url, title, shown: `关闭弹窗${which ? `（${which}）` : ''}，从下到上：\n${view.layers.map((layer) => `${name(layer)}，关闭按钮：${layer.close ? `@${layer.close.rect}` : '没有认出来'}`).join('\n') || '没有认出弹窗'}`, part: 1, parts: 1, raw });
    if (!picked) {
      if (view.top) return { ok: false, error: `没有关。开着的弹窗里没有“${which}”，现在开着的是：${view.layers.map(name).reverse().join('、')}` };
      return { ok: false, none: true, error: '页面上没有盖住内容的弹窗，可能已经关了' };
    }
    // 没说关哪个时，最上面那层如果点不到，说明上下认反了，换另一层。
    for (const layer of which ? [picked] : [...view.layers].reverse()) {
      if (!layer.close) continue;
      let result;
      try {
        result = await this.act((pageId) => this.client.call('input_click', { pageId, id: layer.close.id, clickCount: 1, force: false, purpose: '点弹窗的关闭按钮' }));
      } catch (err) {
        if (!COVERED.test(`${err.code || ''} ${err.message || ''}`)) throw err;
        if (which && layer !== view.top) return { ok: false, error: `没有关。“${name(layer)}”被上面的“${name(view.top)}”挡住了，要先关上面那个` };
        continue;
      }
      if (result.stale && retry) return this.closePopup(which, { retry: false });
      if (!result.ok) return result;
      const left = view.layers.filter((other) => other !== layer).map(name).reverse();
      return { ...result, closed: name(layer), ...(left.length ? { still_open: left.join('、') } : {}) };
    }
    if (view.layers.length > 1) return { ok: false, error: `“${name(picked)}”没有认出关闭按钮，没有关。用 find 找它的关闭按钮` };
    return { ...(await this.press('Escape')), closed: name(picked), note: '没有找到关闭按钮，按了 Escape' };
  }

  press(key, { modifiers = [] } = {}) {
    if (this.dialog && !modifiers.length && /^(?:enter|escape|esc)$/i.test(key)) return this.answerDialog({ accept: /^enter$/i.test(key), overwrite: false });
    this.dialog = null;
    return this.act((pageId) => this.client.call('input_press', { pageId, key, ...(modifiers.length ? { modifiers } : {}), purpose: `按键 ${key}` }));
  }

  answerDialog(answer) {
    const { dialog } = this;
    this.dialog = null;
    this.dialogs.delete(this.pageId);
    if (typeof dialog === 'string') this.told.add(`closed ${dialog}`);
    const args = { ...answer, purpose: answer.accept ? '确定网页对话框' : '取消网页对话框' };
    if (typeof dialog === 'string') args.dialogId = dialog;
    return this.act((pageId) => this.client.call('page_handle_dialog', { pageId, ...args }));
  }

  // 三种滚法：滚到某个元素、滚到头或尾、滚一段距离。inside 是页面里单独滚动的那一块。
  scroll({ direction = 'down', amount = 600, ref, inside }) {
    const container = inside ? { container: this.target(inside) } : {};
    let how;
    if (ref) how = { target: this.target(ref) };
    else if (direction === 'top' || direction === 'bottom') how = { edge: direction === 'top' ? 'start' : 'end', axis: 'vertical' };
    else how = { up: { deltaY: -amount }, down: { deltaY: amount }, left: { deltaX: -amount }, right: { deltaX: amount } }[direction];
    if (!how) throw new Error(`不支持的滚动方向：${direction}`);
    return this.act((pageId) => this.client.call('input_scroll', { pageId, ...how, ...container, purpose: '滚动页面' }));
  }

  async go({ direction = 'back', steps = 1 } = {}) {
    const { pageId } = this;
    const back = direction === 'back';
    // 连着走两步时，前一步还没完成就走下一步，两次跳转会撞在一起：先等前一步完成。
    const from = await (this.leaving ? this.waitReady(pageId, this.leaving) : this.state()).catch(() => null);
    this.actingAt = Date.now();
    const moved = await this.withPage((id) => this.client.call('page_go', { pageId: id, direction, steps, purpose: back ? '返回之前的页面' : '前进到后面的页面' })).catch((err) => {
      if (!back || !this.openers.has(pageId)) throw err;
      return { navigationStarted: false };
    });
    this.actedAt = Date.now();
    if (moved?.navigationStarted !== false) {
      this.leaving = from?.url || null;
      const { title, url } = moved?.destination || {};
      return { ok: true, ...(title || url ? { to: [title, url].filter(Boolean).join(' ') } : {}) };
    }
    // 新标签页没有上一页：回到打开它的那一页。
    const opener = back && this.openers.get(pageId);
    if (!opener) return { ok: false, error: back ? '没有上一页可以返回' : '没有下一页可以前进' };
    this.pageId = opener;
    this.view = null;
    this.facing(this.dialogs.get(opener));
    await this.bringToFront(opener);
    return { ok: true, ...(this.names.get(opener) ? { to: this.names.get(opener) } : {}), note: '这个标签页没有上一页，回到了打开它的那一页' };
  }

  // ---------- 标签页 ----------

  async listTabs() {
    const listed = await this.client.call('page_list', { fleetId: await this.ensureFleet() });
    const pages = Array.isArray(listed) ? listed : listed?.pages || listed?.items || [];
    for (const { pageId, title, url } of pages) {
      this.mine.add(pageId);
      if (title || url) this.names.set(pageId, title || url);
    }
    return pages
      .filter((page) => page.pageId && !/clos/i.test(page.lifecycle || ''))
      .map((page, i) => ({ id: page.pageId, position: i + 1, title: page.title && page.title !== page.url ? page.title : '', url: page.url || '', current: page.pageId === this.pageId }));
  }

  // 给模型看的清单：序号、标题、网址，标出现在操作的是哪一个。
  showTabs(tabs) {
    return tabs.map(({ position, title, url, current }) => `${position}. ${title || '空白页'} ${url}${current ? '（当前）' : ''}`).join('\n');
  }

  // 按序号，或者标题、网址里的几个字找标签页。
  matchTabs(tabs, which) {
    const want = String(which).trim().toLowerCase();
    const byPosition = /^\d+$/.test(want) && tabs[Number(want) - 1];
    if (byPosition) return [byPosition];
    return want ? tabs.filter(({ title, url }) => title.toLowerCase().includes(want) || url.toLowerCase().includes(want)) : [];
  }

  async tabList() {
    return { tabs: this.showTabs(await this.listTabs()) || '没有打开的标签页' };
  }

  async switchTab(which) {
    const tabs = await this.listTabs();
    const found = this.matchTabs(tabs, which);
    // 几个都对得上时，用户多半是想离开现在这一页。
    const tab = found.find((item) => !item.current) || found[0];
    if (!tab) return { ok: false, error: '没有找到这个标签页。从下面选一个，用序号再试', tabs: this.showTabs(tabs) };
    await this.useTab(tab.id);
    return { ok: true, title: tab.title, url: tab.url };
  }

  // 不说是哪一个，就关掉现在这一页。
  async closeTab(which = '') {
    const tabs = await this.listTabs();
    const found = String(which).trim() ? this.matchTabs(tabs, which) : tabs.filter((tab) => tab.current);
    // 关掉就找不回里面填的内容了，所以对得上好几个时不猜。
    if (found.length !== 1) {
      return { ok: false, error: found.length ? '有几个标签页都对得上，没有关。用序号指定要关哪一个' : '没有找到这个标签页，没有关。从下面选一个，用序号再试', tabs: this.showTabs(tabs) };
    }
    const [tab] = found;
    this.told.add(`close ${tab.id}`);
    const result = await this.client.call('page_close', { pageId: tab.id, purpose: '用户要求关闭这个标签页' });
    if (result?.closed === false) this.told.delete(`close ${tab.id}`);
    if (result?.closed === false) return { ok: false, error: '没有关掉，网页可能在问要不要离开。让用户在网页上确认' };
    const opener = this.openers.get(tab.id);
    this.openers.delete(tab.id);
    for (const [page, from] of this.openers) if (from === tab.id) this.openers.delete(page);
    if (!tab.current) return { ok: true, title: tab.title };
    // 关的是正在操作的这一页：回到打开它的那一页，没有的话就用剩下的最后一页。
    const rest = tabs.filter((item) => item.id !== tab.id);
    const next = rest.find((item) => item.id === opener) || rest.at(-1);
    if (next) await this.useTab(next.id);
    else {
      this.pageId = null;
      this.view = null;
    }
    return { ok: true, title: tab.title, now: next ? next.title || '空白页' : '没有打开的标签页了' };
  }

  async useTab(pageId) {
    this.pageId = pageId;
    this.view = null;
    this.facing(this.dialogs.get(pageId));
    await this.bringToFront(pageId);
  }
}

module.exports = { Browser };
