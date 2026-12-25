'use strict';

// 不常用、但偶尔非它不可的操作。名字和 WebCross 的动作一一对应（Input.drag → input_drag）。
//
// 它们不逐个告诉模型，否则每次回复都要带上十几份参数说明。模型只看到一个入口 more 和动作名称：
// 参数给对了就直接执行；缺参数或者出错时，才把这一个动作的参数说明交给它。
//
// 没有配给 agent 的动作，以及原因，见 README 的“工具”一节。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { explain } = require('./receipt');

const TEXT_LIMIT = 4000;
const LIST_LIMIT = 20;
// 图片太大就不发给模型看了，只留文件。
const IMAGE_LIMIT = 15 * 1024 * 1024;

const REF = { type: 'STRING', description: 'Element id n_…, or css=<selector>' };
const text = (description) => ({ type: 'STRING', ...(description ? { description } : {}) });
const number = (description) => ({ type: 'NUMBER', ...(description ? { description } : {}) });
const flag = (description) => ({ type: 'BOOLEAN', ...(description ? { description } : {}) });
const list = (description) => ({ type: 'ARRAY', items: { type: 'STRING' }, description });

const given = (value) => value !== undefined && value !== null && value !== '';
// 去掉没填的参数：WebCross 会拒绝不属于这种用法的字段，哪怕是空的。
const only = (fields) => Object.fromEntries(Object.entries(fields).filter(([, value]) => given(value)));
const listOf = (value) => (Array.isArray(value) ? value : given(value) ? [value] : []).map(String);
const clip = (value, limit = TEXT_LIMIT) => {
  const full = typeof value === 'string' ? value : JSON.stringify(value);
  return full && full.length > limit ? `${full.slice(0, limit)}\n...(后面的已省略)` : full;
};
const same = (a, b) => String(a).replace(/\s+/g, '').toLowerCase() === String(b).replace(/\s+/g, '').toLowerCase();

// 本机路径：可以写 ~ 开头，也可以只写文件名，默认放在“下载”文件夹。
function localPath(name) {
  const value = String(name).trim().replace(/^["']|["']$/g, '');
  if (/^~(?=$|[\\/])/.test(value)) return path.join(os.homedir(), value.slice(1));
  return path.isAbsolute(value) || /^[a-z]:[\\/]/i.test(value) ? value : path.join(os.homedir(), 'Downloads', value);
}

function fileNameOf(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || '').replace(/[\\/:*?"<>|]/g, '_');
  } catch {
    return '';
  }
}

function existing(files) {
  const paths = listOf(files).map(localPath);
  if (!paths.length) throw new Error('需要提供 files，写本机文件的完整路径');
  const missing = paths.filter((file) => !fs.existsSync(file));
  if (missing.length) throw new Error(`本机没有这个文件：${missing.join('、')}。问用户文件在哪里`);
  return paths;
}

function dataUrl(shot) {
  if (shot.data) return shot.data.startsWith('data:') ? shot.data : `data:${shot.mimeType || 'image/png'};base64,${shot.data}`;
  if (!shot.path || !fs.existsSync(shot.path) || fs.statSync(shot.path).size > IMAGE_LIMIT) return '';
  return `data:${shot.mimeType || 'image/png'};base64,${fs.readFileSync(shot.path).toString('base64')}`;
}

// 只有桌面版里有 nativeImage；命令行里运行时不缩小，按原图的比例换算。
function shrink(shot) {
  const scale = Number(shot.scaleFactor) || 1;
  if (scale <= 1.01) return null;
  try {
    const { nativeImage } = require('electron');
    const url = dataUrl(shot);
    const full = url && nativeImage.createFromDataURL(url);
    if (!full || full.isEmpty()) return null;
    const image = full.resize({ width: Math.round(shot.width / scale), quality: 'good' });
    return { ...image.getSize(), scale: 1, image: image.toDataURL() };
  } catch {
    return null;
  }
}

const clicks = (count) => Math.min(100, Math.max(1, Math.floor(Number(count)) || 1));

const ACTIONS = [
  // ---------- DOM ----------
  {
    name: 'dom_get_img',
    description: 'Save images from the page as files.',
    parameters: { type: 'OBJECT', properties: { refs: list('Ids of the images') }, required: ['refs'] },
    run: async (browser, { refs }) => {
      const targets = listOf(refs).slice(0, 32).map((ref) => browser.target(ref));
      const options = { format: 'file', imageFormat: 'auto', quality: 80, timeoutMs: 3000 };
      const data = await browser.onPage('dom_get_img', { targets, options }, '把页面上的图片存成文件');
      const items = data.items || [];
      const saved = items.filter((item) => item.ok).map((item) => item.info?.path || item.info?.filePath || '已保存');
      const failed = items.filter((item) => !item.ok).map((item) => item.error?.message || '没有存下来');
      return { ok: saved.length > 0, saved, ...(failed.length ? { error: failed.join('；') } : {}) };
    },
  },

  // ---------- 输入 ----------
  {
    name: 'input_select',
    description: 'Choose in a dropdown, or set a date, time or color field. Omit values to see the options.',
    parameters: {
      type: 'OBJECT',
      properties: { ref: REF, values: list('Option texts, or one value such as 2026-01-31, 09:30, #FF6600') },
      required: ['ref'],
    },
    run: async (browser, { ref, values }) => {
      const wanted = listOf(values);
      const target = browser.target(ref);
      const box = await browser.onPage('dom_inspect_select', target, '查看这个选择框有哪些选项');
      if (!box.options) {
        if (!wanted.length) return { ok: true, options: only({ type: box.type, value: box.value, ...box.constraints }) };
        return browser.act((pageId) => browser.client.call('input_select', { pageId, ...target, value: wanted[0], purpose: '填写日期、时间或颜色' }));
      }
      const usable = box.options.filter((item) => !item.disabled);
      const options = clip(usable.map((item) => `${item.label}${item.selected ? '（已选）' : ''}`).join('\n'));
      if (!wanted.length) return { ok: true, options };
      const picked = wanted.map((want) => usable.find((item) => same(item.label, want) || item.value === want) || usable.find((item) => item.label.includes(want)));
      if (picked.includes(undefined)) return { ok: false, error: `没有“${wanted[picked.indexOf(undefined)]}”这个选项`, options };
      return browser.act((pageId) => browser.client.call('input_select', { pageId, ...target, selections: picked.map(({ value }) => ({ value })), purpose: '在下拉框里选择' }));
    },
  },
  {
    name: 'input_click',
    description: 'Double click.',
    parameters: { type: 'OBJECT', properties: { ref: REF, count: number('Default 2') }, required: ['ref'] },
    run: (browser, { ref, count = 2 }) => browser.click(ref, { count: clicks(count) }),
  },
  {
    name: 'input_drag',
    description: 'Drag an element onto another one, or by a distance (sliders, sorting, maps).',
    parameters: {
      type: 'OBJECT',
      properties: { ref: REF, to: text('Id of the target'), dx: number('Or pixels to the right'), dy: number('Or pixels down') },
      required: ['ref'],
    },
    run: (browser, { ref, to, dx, dy }) => {
      const end = given(to) ? browser.target(to) : null;
      const target = end ? only({ destinationId: end.id, destinationSelector: end.selector }) : only({ deltaX: dx, deltaY: dy });
      if (!Object.keys(target).length) throw new Error('要说明拖到哪里：to，或者 dx、dy');
      return browser.act((pageId) => browser.client.call('input_drag', { pageId, ...browser.target(ref), ...target, purpose: '拖动页面元素' }));
    },
  },
  {
    name: 'input_move',
    description: 'Hover over an element without clicking, for example to open a menu.',
    parameters: { type: 'OBJECT', properties: { ref: REF }, required: ['ref'] },
    run: (browser, { ref }) => browser.act((pageId) => browser.client.call('input_move', { pageId, ...browser.target(ref), purpose: '把鼠标移到页面元素上' })),
  },

  // ---------- 页面 ----------
  {
    name: 'page_click',
    description: 'Click a point (x, y) in the latest screenshot, in its pixels. Only for things that are not in the tree, such as canvas and maps. Take page_screenshot first.',
    parameters: { type: 'OBJECT', properties: { x: number(), y: number() }, required: ['x', 'y'] },
    run: async (browser, args) => {
      // 模型给的其实是编号，就按编号点。
      if (isRef(args.ref) && !given(args.x)) return browser.click(args.ref);
      const shot = browser.shot?.pageId === browser.pageId ? browser.shot : null;
      if (!shot) throw new Error('先用 page_screenshot 截一张当前页面，再按截图上的位置点');
      const [x, y] = [Number(args.x), Number(args.y)];
      if (!(x >= 0 && x <= shot.width && y >= 0 && y <= shot.height)) throw new Error(`位置不在截图里，截图是 ${shot.width}×${shot.height}`);
      const [left, top] = [x / shot.scale, y / shot.scale];
      // 模型看图估的位置常常偏十几个像素，小按钮就点空了。点空时不点，把旁边能点的那几行给它。
      await browser.observe();
      const { view } = browser;
      const { hit, near } = view.around(left, top);
      if (!hit && near.length) return { ok: false, error: `没有点。这个位置上没有能点的东西，旁边有下面这些，用 click 按编号点`, matches: near.map((node) => view.line(node)).join('\n') };
      const result = await browser.act((pageId) => browser.client.call('page_click', { pageId, x: left, y: top, clickCount: 1, purpose: '点击页面上的一个位置' }));
      return hit && result.ok ? { ...result, hit: view.line(hit) } : result;
    },
  },
  {
    name: 'page_go',
    description: 'Go forward, or back several pages.',
    parameters: { type: 'OBJECT', properties: { direction: { type: 'STRING', enum: ['forward', 'back'] }, steps: number('Default 1') } },
    run: (browser, args) => browser.go({ direction: args.direction === 'back' ? 'back' : 'forward', steps: Math.max(1, Math.floor(Number(args.steps)) || 1) }),
  },
  {
    name: 'page_reload',
    description: 'Reload the page.',
    parameters: { type: 'OBJECT', properties: {} },
    run: (browser) => browser.act((pageId) => browser.client.call('page_reload', { pageId, purpose: '刷新页面' })),
  },
  {
    name: 'page_screenshot',
    description: 'Take a screenshot and look at it: images, charts, maps, layout.',
    parameters: { type: 'OBJECT', properties: { ref: { ...REF, description: 'Only this element' }, full_page: flag() } },
    run: async (browser, args) => {
      const target = given(args.ref) ? browser.target(args.ref) : {};
      const fullPage = args.full_page === true && !given(args.ref);
      const shot = await browser.onPage('page_screenshot', { fullPage, ...target, options: { format: 'file' } }, '截取页面画面');
      // 只有截的是当前可见的画面，才能拿它上面的位置去点。
      // 屏幕缩放 150% 时，截图比页面大 1.5 倍。缩回页面大小再给模型：它估的位置就是页面上的位置，图也传得更快。
      const small = shrink(shot);
      const seen = small || { width: shot.width, height: shot.height, scale: shot.scaleFactor || 1, image: dataUrl(shot) };
      browser.shot = fullPage || given(args.ref) ? null : { pageId: browser.pageId, width: seen.width, height: seen.height, scale: seen.scale };
      return { ok: true, ...only({ path: shot.path, width: seen.width, height: seen.height }), image: seen.image };
    },
  },
  {
    name: 'page_handle_dialog',
    description: 'Answer a browser dialog (alert, confirm, prompt, file open or save).',
    parameters: { type: 'OBJECT', properties: { accept: flag(), text: text('Answer for a prompt'), files: list('Local file paths for a file dialog'), overwrite: flag() }, required: ['accept'] },
    run: (browser, args) => {
      const accept = args.accept !== false && args.accept !== 'false';
      const saving = browser.dialogType === 'file-save';
      const files = accept && listOf(args.files).length ? (saving ? listOf(args.files).map(localPath) : existing(args.files)) : undefined;
      return browser.answerDialog({ accept, overwrite: Boolean(args.overwrite && accept && files?.length === 1), ...only({ promptText: accept ? args.text : undefined, files }) });
    },
  },

  // ---------- 文件和下载 ----------
  {
    name: 'file_handle_chooser',
    description: 'Put local files into an upload field. Only for files the user named.',
    parameters: { type: 'OBJECT', properties: { files: list('Full local paths'), ref: { ...REF, description: `${REF.description}. Omit to use the only file input on the page` } }, required: ['files'] },
    run: (browser, args) => {
      const files = existing(args.files);
      const target = given(args.ref) ? browser.target(args.ref) : { selector: 'input[type=file]' };
      return browser.act((pageId) => browser.client.call('file_handle_chooser', { pageId, files, ...target, overwrite: false, purpose: '上传用户指定的本机文件' }));
    },
  },
  {
    name: 'download_start',
    description: 'Download a file by its link. For a download button, just click it.',
    parameters: { type: 'OBJECT', properties: { url: text(), path: text('File name or full path. Default: the Downloads folder') }, required: ['url'] },
    run: async (browser, args) => {
      const url = new URL(String(args.url), browser.lastSeenUrl || undefined).href;
      const savePath = localPath(args.path || fileNameOf(url) || 'download');
      const data = await browser.onPage('download_start', { url, savePath, overwrite: false }, '下载文件');
      return { ok: true, id: browser.short('d', data?.downloadId || data?.id), path: data?.savePath || savePath, state: data?.state || 'started' };
    },
  },
  {
    name: 'download_list',
    description: 'List recent downloads and their progress.',
    parameters: { type: 'OBJECT', properties: {} },
    run: async (browser) => {
      const data = await browser.onFleet('download_list', { limit: LIST_LIMIT }, '查看下载进度');
      const downloads = (data.downloads || []).map((item) => only({
        id: browser.short('d', item.downloadId),
        file: item.filename || (item.savePath || '').split(/[\\/]/).pop(),
        state: item.state,
        progress: item.totalBytes ? `${Math.round((item.receivedBytes / item.totalBytes) * 100)}%` : undefined,
        path: item.state === 'completed' ? item.savePath : undefined,
        error: item.failure?.message,
      }));
      return { ok: true, downloads };
    },
  },
  {
    name: 'download_control',
    description: 'Pause, resume or cancel a download.',
    parameters: { type: 'OBJECT', properties: { id: text('From download_list, e.g. d1'), command: { type: 'STRING', enum: ['pause', 'resume', 'cancel'] } }, required: ['id', 'command'] },
    run: async (browser, { id, command }) => {
      const data = await browser.onFleet('download_control', { downloadId: browser.long(id), command }, '控制下载');
      return { ok: true, state: data.currentState };
    },
  },
];

// ---------- 入口 ----------

const ENTRY = 'more';
const byName = new Map(ACTIONS.map((action) => [action.name, action]));

// 参数说明写成一行一个，比完整的格式定义短得多。
function usage({ description, parameters }) {
  const { properties, required = [] } = parameters;
  const lines = Object.entries(properties).map(([name, { type, enum: choices, description: about }]) => {
    const kind = choices ? choices.join('|') : type.toLowerCase();
    return `${name}${required.includes(name) ? '（必填）' : ''}: ${kind}${about ? ` ${about}` : ''}`;
  });
  return [description, ...lines].join('\n');
}

// 参数放在 args 里，但模型有时会直接写在外面，或者写成一段 JSON 文字，都认。
function argumentsOf({ action, args, ...rest }) {
  let inner = args;
  if (typeof args === 'string') {
    try {
      inner = JSON.parse(args);
    } catch {
      inner = {};
    }
  }
  const found = { ...rest, ...(inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : {}) };
  // 截图上的位置，模型有时写成 ref="708,528"、x="708,528" 或 [708,528]，都认。
  if (action === 'page_click' && !(isNumber(found.x) && isNumber(found.y))) {
    const point = [found.ref, found.x, found.point, found.position, found.coordinate, found.coordinates, args]
      .map((value) => /^\D{0,3}(\d+(?:\.\d+)?)\D{1,6}(\d+(?:\.\d+)?)\D{0,2}$/.exec(Array.isArray(value) ? value.join(',') : typeof value === 'string' ? value.trim() : '')).find(Boolean);
    if (point) return { x: Number(point[1]), y: Number(point[2]) };
  }
  return found;
}

const isRef = (value) => /^\[?n_[0-9a-f]{16,32}\]?$/.test(String(value ?? '').trim());
const isNumber = (value) => given(value) && Number.isFinite(Number(value));

// 照着写就能用的例子，比只说“填好参数”有用。
function example({ name, parameters }) {
  const sample = ({ type, enum: choices }, key) => (choices ? choices[0] : type === 'NUMBER' ? 300 : type === 'BOOLEAN' ? true : type === 'ARRAY' ? ['…'] : /ref|^to$|from/.test(key) ? 'n_…' : '…');
  const args = Object.fromEntries((parameters.required || []).map((key) => [key, sample(parameters.properties[key], key)]));
  return JSON.stringify({ action: name, args });
}

async function runAction(browser, call) {
  const action = byName.get(call.action);
  if (!action) return { ok: false, error: `没有 ${call.action} 这个动作` };
  const args = argumentsOf(call);
  const { required = [] } = action.parameters;
  const byRef = action.name === 'page_click' && isRef(args.ref);
  const lacking = byRef ? [] : required.filter((name) => !given(args[name]));
  // 填了参数但没填对，要明说没有执行。说成“完成”，模型会照原样再来一遍。
  if (lacking.length && Object.values(args).some(given)) return { ok: false, error: `没有执行：缺 ${lacking.join('、')}。照这个样子写：${example(action)}`, usage: usage(action) };
  if (lacking.length) {
    return { ok: true, usage: usage(action), note: `还没有执行。照这个样子再调用一次：${example(action)}` };
  }
  try {
    return await action.run(browser, args);
  } catch (err) {
    return { ...explain(err), usage: usage(action) };
  }
}

// 每个动作用到的参数都要写进工具格式里。只在用法说明里提到、格式里没有的参数，模型填不进去。
const ARGS = {};
for (const { parameters } of ACTIONS) {
  for (const [name, { type, items }] of Object.entries(parameters.properties)) ARGS[name] ||= { type, ...(items ? { items } : {}) };
}

const ENTRY_TOOL = {
  name: ENTRY,
  description: 'Less common actions: dropdowns and dates, drag, hover, screenshots you can see, dialogs, uploads, downloads.',
  parameters: {
    type: 'OBJECT',
    properties: {
      action: { type: 'STRING', enum: ACTIONS.map(({ name }) => name) },
      args: { type: 'OBJECT', description: 'Omit to see what it takes', properties: ARGS },
    },
    required: ['action'],
  },
  run: runAction,
};

// 入口里的调用换成具体的动作，给界面和日志用。
function unwrap({ name, args = {} }) {
  return name === ENTRY && byName.has(args.action) ? { name: args.action, args: argumentsOf(args) } : { name, args };
}

module.exports = { ACTIONS, ENTRY_TOOL, unwrap };
