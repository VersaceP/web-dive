'use strict';

// WebCross 的页面结构（DOM.getAXTree）。给模型看的一律是原文：不改字、不改名、不调顺序、不略过，只按行切片。
// 下面把原文读成节点，只给程序自己用：关弹窗、按截图上的位置点击、界面上显示点了什么、认出密码框。
// 每一行的格式：
//   depth [n_<16 位>] role "name" description="…" [flag,…,ev{a|b}] @x,y,w,h text="…" vis=↓|∅
//   state{k=v} scroll{k=v} attrs{k="v"} rel{name:[id]} component=c_… truncated{"/name"}
// 后面这些部分都可能没有，但顺序固定。文字都是 JSON 字符串，WebCross 最多给 50 字，截断的写在 truncated 里。

const LINE = /^(\d+) \[(n_[0-9a-f]{16}(?:[0-9a-f]{16})?)\] ([^\s"[]+)(?: ("(?:[^"\\]|\\.)*"))?(.*)$/;
const TEXT_FIELD = /^(description|ariaValueText|text)=("(?:[^"\\]|\\.)*")/;
const BLOCK_FIELD = /^(state|scroll|attrs|rel|truncated)\{/;

// 每片的长度。小红书一页 5 万到 10 万字，切成 7 到 12 片。
const SLICE_CHARS = 8000;
// 查找结果里，每段开头写行号的那一行大约多长。
const HEAD_CHARS = 28;

// 可以操作的元素。
const CONTROLS = new Set([
  'link', 'button', 'textField', 'searchBox', 'textArea', 'spinButton', 'slider', 'switch', 'tab', 'treeItem',
  'checkBox', 'radioButton', 'toggleButton', 'popUpButton', 'comboBox', 'comboBoxMenuButton', 'comboBoxGrouping', 'comboBoxSelect',
  'textFieldWithComboBox', 'menuItem', 'menuItemCheckBox', 'menuItemRadio', 'menuListOption', 'listBoxOption', 'disclosureTriangle',
  'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'option', 'date', 'dateTime', 'inputTime', 'colorWell',
]);
const EDITABLE = /^(?:text(?:Field|Area|box)|search[Bb]ox|spinButton|textFieldWithComboBox|date|dateTime|inputTime)/;
const POPUP = /^(?:alertD|d)ialog$/;
// 关闭按钮：有名字的看名字；没有名字的小图标看位置（见 closeButton）。
const CLOSE = /^(?:(?:关闭|關閉|关掉|close|dismiss)(?:此|这个)?(?:弹窗|彈窗|弹层|浮层|窗口|对话框|提示|广告|按钮|dialog|modal|popup|window|overlay|button)?|[×✕✖╳x])$/i;
const LOGIN = /登录|登陆|登錄|登入|注册|login|log in|sign ?in|sign ?up|手机号/i;
const PICTURE = /^(?:canvas|graphicsDocument|image|video|embeddedObject|pluginObject)$/i;
const BACKDROP = /遮罩|蒙层|\bmask\b|backdrop|\boverlay\b/i;

function unquote(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(1, -1);
  }
}

// 表格的一行、列表的一项。
const TABLE_ROW = /^(?:row|layoutTableRow)$/i;
const ROW = /^(?:row|layoutTableRow|listItem|treeItem|article)$/i;
// 整行给全的上限：最多几行表格，每行最多几行原文。更大的多半是整块内容，不是一行。
const WHOLE_ROWS = 3;
const ROW_LINES = 60;

const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

// 返回从 { 开始、配对的 } 结束的一段的长度。引号里的括号不算。
function blockLength(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '"') {
      for (i += 1; i < text.length && text[i] !== '"'; i += 1) if (text[i] === '\\') i += 1;
    } else if (text[i] === '{' || text[i] === '[') depth += 1;
    else if (text[i] === '}' || text[i] === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

function readBlock(text) {
  const values = {};
  const items = [];
  const pattern = /(?:([A-Za-z_][\w:-]*)|("(?:[^"\\]|\\.)*"))(?:[=:]("(?:[^"\\]|\\.)*"|\[[^\]]*\]|[^,}]*))?/g;
  for (const [, bare, quoted, value] of text.slice(1, -1).matchAll(pattern)) {
    const key = bare ?? unquote(quoted);
    if (value === undefined) items.push(key);
    else values[key] = value.startsWith('"') ? unquote(value) : value;
  }
  return { values, items };
}

function parseLine(line) {
  const match = LINE.exec(line);
  if (!match) return null;
  const node = {
    depth: Number(match[1]), id: match[2], role: match[3], name: match[4] ? unquote(match[4]) : '',
    flags: [], attrs: {}, state: {}, cut: [], hidden: false, off: false,
  };
  let rest = match[5];
  while ((rest = rest.trimStart())) {
    const text = TEXT_FIELD.exec(rest);
    if (text) {
      node[text[1]] = unquote(text[2]);
      rest = rest.slice(text[0].length);
      continue;
    }
    if (rest[0] === '[') {
      const length = blockLength(rest);
      node.flags = rest.slice(1, length - 1).split(',');
      rest = rest.slice(length);
      continue;
    }
    const block = BLOCK_FIELD.exec(rest);
    if (block) {
      const start = block[1].length;
      const length = blockLength(rest.slice(start));
      const { values, items } = readBlock(rest.slice(start, start + length));
      if (block[1] === 'truncated') node.cut = items;
      else if (block[1] === 'attrs' || block[1] === 'state') node[block[1]] = values;
      else if (block[1] === 'scroll') node.scroll = values;
      rest = rest.slice(start + length);
      continue;
    }
    if (rest[0] === '@') node.rect = rest.slice(1).split(' ', 1)[0].split(',').map(Number);
    if (rest.startsWith('vis=')) {
      node.hidden = rest[4] === '∅';
      node.off = rest[4] === '↓';
    }
    // 不认识的新字段只跳过它自己，不影响后面的内容。
    const space = rest.indexOf(' ');
    rest = space < 0 ? '' : rest.slice(space);
  }
  return node;
}

const has = (node, flag) => node.flags.includes(flag);
const isCut = (node, field) => node.cut.includes(field) || node.cut.includes(field.slice(1));
const squash = (text) => oneLine(text).replace(/\s/g, '').toLowerCase();

// 按行切片，不把一行切断。返回每片从第几行到第几行（从 0 开始，不含末尾）。
function slices(lines, limit = SLICE_CHARS) {
  const found = [];
  let from = 0;
  let size = 0;
  lines.forEach((line, i) => {
    if (size + line.length + 1 > limit && i > from) {
      found.push([from, i]);
      from = i;
      size = 0;
    }
    size += line.length + 1;
  });
  if (from < lines.length) found.push([from, lines.length]);
  return found;
}

// 查找时不看编号和坐标：那里面的字母和数字不是页面内容（查“D”曾经命中 1500 行）。
const searchable = (line) => line.replace(/\[n_[0-9a-f]+\]/g, '').replace(/ @-?\d+(?:,-?\d+){3}/, '').toLowerCase();

// 一两个字母的词要单独成词才算（“动车(D)”算，“dialog”不算）；这样找不到，才算里面含有它的。
function matcher(word, lines) {
  const plain = word.toLowerCase();
  if (/^[a-z]{1,2}$/.test(plain)) {
    const alone = new RegExp(`(?<![a-z0-9_-])${plain}(?![a-z0-9_-])`);
    if (lines.some((line) => alone.test(line))) return (line) => alone.test(line);
  }
  return (line) => line.includes(plain);
}

class PageView {
  constructor(text, { pageId = '', url = '', title = '' } = {}) {
    this.pageId = pageId;
    this.url = url;
    this.title = title;
    this.raw = String(text || '');
    this.lines = this.raw.split('\n');
    while (this.lines.length && !this.lines.at(-1).trim()) this.lines.pop();
    this.parts = slices(this.lines);
    this.nodes = [];
    this.byId = new Map();
    const path = [];
    let main = '';
    this.lines.forEach((line, i) => {
      // 没有 parent 的那个框架才是主页面。内嵌的小框架可能排在它前面。
      if (!main && line.startsWith('frame [') && !line.includes(' parent=[')) main = /\broot=\[(n_[0-9a-f]+)\]/.exec(line)?.[1] || '';
      const node = parseLine(line);
      if (!node) return;
      while (path.length && path.at(-1).depth >= node.depth) path.pop();
      node.line = i;
      node.parent = path.at(-1) || null;
      node.children = [];
      node.parent?.children.push(node);
      path.push(node);
      this.nodes.push(node);
      this.byId.set(node.id, node);
    });
    const pages = this.nodes.filter((node) => node.role === 'rootWebArea' && node.rect);
    this.screen = (this.byId.get(main)?.rect ? this.byId.get(main) : pages.sort((one, other) => other.rect[2] * other.rect[3] - one.rect[2] * one.rect[3])[0])?.rect || null;
  }

  // ---------- 给模型看的原文 ----------

  // 第几片，从 1 开始。
  slice(part = 1) {
    const total = Math.max(1, this.parts.length);
    const index = Math.min(Math.max(1, Math.floor(part) || 1), total);
    const [from, to] = this.parts[index - 1] || [0, 0];
    return { text: this.lines.slice(from, to).join('\n'), part: index, parts: total, range: `第 ${index} 片，共 ${total} 片（第 ${from + 1}–${to} 行，共 ${this.lines.length} 行）` };
  }

  partOf(line) {
    return this.parts.findIndex(([, to]) => line < to) + 1;
  }

  // 一个元素连同它里面的全部内容，到第几行为止（不含）。
  endOf(node) {
    let last = node;
    while (last.children.length) last = last.children.at(-1);
    return last.line + 1;
  }

  // 元素在表格的哪一行、列表的哪一项里。
  rowOf(node) {
    for (let up = node; up; up = up.parent) if (ROW.test(up.role)) return up;
    return null;
  }

  // 在整份原文里找：行里有这个词、或者角色对得上的，连同前后几行原样给出来。挨着的合成一段。
  // 按词查到了表格里的某几行（命中的词最多的），就把那几行整行给全，放在最前面：一行里的按钮常常离开头几十行，
  // 只看前后几行，会把上一行的按钮当成它的（G302 点成了 T1052）。表格里的其他命中，前后几行也不跨到别的行。
  // 放不下时按同样的长度切片，说明一共几片，不悄悄截掉。
  find({ words = [], roles = [], before = 1, after = 1, part = 1 }) {
    const kinds = new Set(roles.map((role) => role.toLowerCase()));
    const usable = this.nodes.filter((node) => !kinds.size || kinds.has(node.role.toLowerCase()));
    const plain = usable.map((node) => [node, searchable(this.lines[node.line])]);
    const texts = plain.map(([, line]) => line);
    const spots = words.length ? words.map((word) => {
      const fits = matcher(word, texts);
      return plain.filter(([, line]) => fits(line)).map(([node]) => node);
    }) : [usable];
    const names = words.length ? words.map((word) => `“${word}”`) : [roles.join('、')];
    const missing = names.filter((_, i) => !spots[i].length);
    const hits = [...new Set(spots.flat())].sort((one, other) => one.line - other.line);
    const whole = words.length ? this.wholeRows(spots) : [];
    const groups = [];
    for (const node of hits) {
      if (whole.some(([from, to]) => node.line >= from && node.line < to)) continue;
      const row = this.rowOf(node);
      const [first, end] = TABLE_ROW.test(row?.role || '') ? [row.line, this.endOf(row)] : [0, this.lines.length];
      const from = Math.max(first, node.line - before);
      const to = Math.min(end, node.line + after + 1);
      if (groups.length && from <= groups.at(-1)[1]) groups.at(-1)[1] = Math.max(groups.at(-1)[1], to);
      else groups.push([from, to]);
    }
    groups.unshift(...whole);
    // 每段写明自己是第几行到第几行、在第几片。一段放不下就从中间断开，两边都写自己的行号。
    const chunks = [[]];
    let size = 0;
    for (const [start, end] of groups) {
      let from = start;
      size += HEAD_CHARS;
      for (let i = start; i < end; i += 1) {
        const length = this.lines[i].length + 1;
        if (size + length > SLICE_CHARS && (i > from || chunks.at(-1).length)) {
          if (i > from) chunks.at(-1).push([from, i]);
          chunks.push([]);
          from = i;
          size = HEAD_CHARS;
        }
        size += length;
      }
      chunks.at(-1).push([from, end]);
    }
    const index = Math.min(Math.max(1, Math.floor(part) || 1), chunks.length);
    const span = (from, to) => (to > from ? `${from}–${to}` : `${from}`);
    const text = chunks[index - 1].map(([from, to]) => [`== 第 ${span(from + 1, to)} 行，第 ${span(this.partOf(from), this.partOf(to - 1))} 片`, ...this.lines.slice(from, to)].join('\n')).join('\n');
    const counts = names.flatMap((name, i) => (spots[i].length ? [`${name} ${spots[i].length} 处`] : []));
    return { text, found: counts.join('，'), missing, part: index, parts: chunks.length };
  }

  // 要整行给全的那几行：看得见，而且命中的词最多。太多行都一样，说明词太宽，就不展开。
  wholeRows(spots) {
    const words = new Map();
    spots.forEach((nodes, i) => {
      for (const node of nodes) {
        const row = node.hidden ? null : this.rowOf(node);
        if (row && !row.hidden) words.set(row, (words.get(row) || new Set()).add(i));
      }
    });
    const most = Math.max(0, ...[...words.values()].map((found) => found.size));
    const best = [...words.keys()].filter((row) => words.get(row).size === most).map((row) => [row.line, this.endOf(row)]);
    const total = best.reduce((sum, [from, to]) => sum + this.lines.slice(from, to).join('\n').length, 0);
    return best.length <= WHOLE_ROWS && best.every(([from, to]) => to - from <= ROW_LINES) && total <= SLICE_CHARS * 0.8 ? best : [];
  }

  // 几个元素连同里面的内容，原样给出来。太长就只给前面的。
  block(nodes, limit = SLICE_CHARS / 2) {
    const lines = nodes.flatMap((node) => this.lines.slice(node.line, this.endOf(node)));
    const [[, end]] = lines.length ? slices(lines, limit) : [[0, 0]];
    return { text: lines.slice(0, end).join('\n'), rest: lines.length - end };
  }

  // 是什么挡在这个元素上面：最上面那层弹窗；不是弹窗的，就是同一个位置上、写在它后面的那一块（例如展开的下拉列表）。
  coverOf(node) {
    const { top } = this.popups();
    if (top && node?.layer !== top) return { title: top.title || '弹窗', roots: top.roots, popup: true };
    if (!node?.rect) return null;
    const x = node.rect[0] + node.rect[2] / 2;
    const y = node.rect[1] + node.rect[3] / 2;
    const above = new Set();
    for (let up = node; up; up = up.parent) above.add(up);
    const over = this.nodes.find(({ hidden, rect, line }) => line >= this.endOf(node) && !hidden && rect && x >= rect[0] && x <= rect[0] + rect[2] && y >= rect[1] && y <= rect[1] + rect[3]);
    if (!over) return null;
    let root = over;
    while (root.parent && !above.has(root.parent)) root = root.parent;
    return { title: '', roots: [root], popup: false };
  }

  // 填完字以后，输入框下面冒出来的候选里，有这几个字的那几项。before 是填之前看得见的编号。
  // 返回 null 表示没有冒出列表；空数组表示有列表，但里面没有这几个字。
  candidates(field, text, before) {
    if (!field?.rect) return null;
    const word = squash(text);
    const [x, y, width, height] = field.rect;
    const inside = (node) => node === field || Boolean(node.parent && inside(node.parent));
    // 有些文字那一行不带坐标，就按它外面那一层的位置算。
    const place = (node) => (node.rect || !node.parent ? node.rect : place(node.parent));
    const below = this.nodes.filter((node) => {
      const at = node.hidden || inside(node) ? null : place(node);
      return at && at[2] > 0 && at[3] > 0 && at[0] < x + width && at[0] + at[2] > x && at[1] >= y + height - 6 && at[1] <= y + height + 420;
    });
    const fresh = below.filter((node) => !before.has(node.id));
    const clickable = (node) => has(node, 'actionable') || CONTROLS.has(node.role) || ROW.test(node.role) || node.flags.some((flag) => flag.startsWith('ev{listener'));
    const found = [];
    for (const node of fresh) {
      if (!squash(this.label(node)).includes(word) || found.some((item) => item.nodes.includes(node))) continue;
      // 能点的常常是外面那一层，连它一起给。外面那层太大，就是整个列表，不算。
      let item = node;
      for (let up = node.parent, i = 0; up && i < 2 && fresh.includes(up) && this.endOf(up) - up.line <= 6 && !clickable(item); up = up.parent, i += 1) if (clickable(up)) item = up;
      // 不能点的只是提示文字，不是候选。
      if (!clickable(item)) continue;
      found.push({ item, nodes: this.under([item]), exact: squash(this.label(node)) === word });
    }
    return found.length || fresh.filter(clickable).length >= 3 ? found.slice(0, 8) : null;
  }

  // 一个元素的原文。
  line(node) {
    return node ? this.lines[node.line] : '';
  }

  // 现在屏幕上看得见、能点或能填的那几行，原文。有弹窗就只列弹窗里的。
  // 写在后面的画在上面，所以太长时留后面的。
  onScreen(limit = SLICE_CHARS / 2) {
    const { top } = this.popups();
    const nodes = (top ? this.under(top.roots) : this.nodes).filter((node) => !node.hidden && !node.off && (has(node, 'actionable') || CONTROLS.has(node.role) || EDITABLE.test(node.role)));
    const lines = [...new Set(nodes.map((node) => node.line))].sort((one, other) => one - other).map((line) => this.lines[line]);
    let from = lines.length;
    for (let size = 0; from > 0 && (size += lines[from - 1].length + 1) <= limit; from -= 1);
    return { text: lines.slice(from).join('\n'), count: lines.length - from, left: from };
  }

  // 看得见、又有内容的元素太少，多半是还没加载完。
  count() {
    return this.nodes.filter((node) => node.role !== 'rootWebArea' && !node.hidden && (this.label(node) || has(node, 'actionable'))).length;
  }

  // ---------- 给程序自己用的 ----------

  label(node) {
    return oneLine(node.name || node.attrs['aria-label'] || node.attrs.title || node.attrs.alt || node.attrs.placeholder || node.text);
  }

  // 界面和日志里怎么称呼它：没有名字的，用里面的文字。
  nameOf(node) {
    if (this.isSearch(node)) return '搜索框';
    const inner = () => this.under([node]).filter((child) => child !== node && !child.hidden && child.role === 'staticText').map((child) => this.label(child)).join(' ');
    return (this.label(node) || inner() || '没有名字的图标').slice(0, 24);
  }

  // 有的网站给搜索框写的提示文字和搜索无关（小红书没登录时是“登录探索更多内容”），界面上要写清楚是搜索框。
  isSearch(node) {
    if (!/^(?:text(?:Field|box)|search[Bb]ox|textFieldWithComboBox|combo[Bb]ox)/.test(node.role)) return false;
    if (/^search/i.test(node.role) || node.attrs.type === 'search') return true;
    for (let up = node.parent; up; up = up.parent) if (up.role === 'search') return true;
    const { id, name, class: className, placeholder } = node.attrs;
    return /(?<!re)search|搜/i.test([id, name, className, placeholder, node.name, node.attrs['aria-label']].filter(Boolean).join(' '));
  }

  // 找出页面上开着的弹窗，从下到上排好。可能不止一层：小红书点开笔记是一层，登录又盖在它上面。
  popups() {
    if (this.layers) return this;
    this.layers = [];
    this.top = null;
    const { screen } = this;
    const inPopup = (node) => Boolean(node) && (POPUP.test(node.role) || inPopup(node.parent));
    const covers = (node, most = Infinity) => Boolean(node.rect) && node.rect[2] >= screen[2] * 0.9 && node.rect[3] >= screen[3] * 0.9 && node.rect[3] <= screen[3] * most;
    // 很多弹窗没有标成 dialog，但后面垫着一层盖住整个屏幕的遮罩（小红书登录的叫“弹窗遮罩”）。顺着遮罩找到弹窗。
    if (screen) for (const mask of this.nodes) {
      const { id, class: className, 'aria-label': aria } = mask.attrs;
      if (mask.layer || inPopup(mask) || mask.hidden || !mask.parent || !covers(mask) || !BACKDROP.test([mask.name, aria, id, className].filter(Boolean).join(' '))) continue;
      mask.backdrop = true;
      const { parent } = mask;
      // 弹窗在遮罩里面；或者两个放在同一个只有一屏大的盒子里；再不然就是紧跟在遮罩后面的那些。
      const inside = mask.children.some((node) => !node.hidden);
      const around = !inside && parent.parent && covers(parent, 1.1) ? parent : null;
      this.addLayer(around ? [around] : inside ? [mask] : parent.children.slice(parent.children.indexOf(mask) + 1), 1);
    }
    for (const node of this.nodes) if (POPUP.test(node.role) && !node.layer) this.addLayer([node], 1);
    // 连遮罩都没写明的：盖住整个屏幕，角上有关闭按钮，下面还有别的内容（小红书的笔记）。
    if (screen) for (const node of this.nodes) {
      if (node.layer || node.hidden || !node.parent || node.children.length < 2 || !covers(node, 1.1) || Math.abs(node.rect[0]) > screen[2] * 0.05 || Math.abs(node.rect[1]) > screen[3] * 0.05) continue;
      const within = new Set(this.under([node]));
      if ([...within].some((child) => child.layer) || !this.closeButton([...within])) continue;
      const below = this.nodes.filter((other) => !other.layer && !within.has(other) && !other.hidden && !other.off && CONTROLS.has(other.role));
      if (below.length >= 3) this.addLayer([node], 0);
    }
    this.layers.sort((one, other) => one.sure - other.sure);
    this.top = this.layers.at(-1) || null;
    return this;
  }

  // 几个元素自己，加上它们下面的全部元素。
  under(roots) {
    const all = [];
    const walk = (node) => {
      all.push(node);
      node.children.forEach(walk);
    };
    roots.forEach(walk);
    return all;
  }

  // sure：有遮罩或标了 dialog 的是 1，靠大小猜出来的是 0。猜出来的排在下面。
  addLayer(found, sure) {
    const roots = found.filter((root) => !root.hidden);
    if (!roots.length) return;
    const layer = { roots, sure };
    const nodes = this.under(roots);
    for (const node of nodes) node.layer = layer;
    layer.close = this.closeButton(nodes);
    const heading = nodes.find((node) => node.role === 'heading' && !node.hidden && this.label(node)) || nodes.find((node) => node.role === 'staticText' && !node.hidden && !node.children.length && /\p{L}{2}/u.test(node.name));
    layer.title = heading ? this.label(heading).slice(0, 24) : '';
    layer.login = LOGIN.test(layer.title) || nodes.some((node) => !node.hidden && EDITABLE.test(node.role) && /手机号|验证码|密码|password|phone/i.test(`${this.label(node)} ${node.attrs.placeholder || ''}`));
    this.layers.push(layer);
  }

  // 弹窗的关闭按钮：先找写着“关闭”的，再找右上角没有名字的小图标，最后找左上角的。
  closeButton(nodes) {
    const { screen } = this;
    // 不算遮罩和盖住整个屏幕的外壳，剩下的就是弹窗占的地方。
    const seen = nodes.filter(({ hidden, off, backdrop, rect }) => !hidden && !off && !backdrop && rect && rect[2] > 0 && rect[3] > 0 && !(screen && rect[2] >= screen[2] * 0.9 && rect[3] >= screen[3] * 0.9));
    if (!seen.length) return null;
    const buttons = seen.filter((node) => (has(node, 'actionable') || node.role === 'button') && !EDITABLE.test(node.role) && !node.children.some((child) => EDITABLE.test(child.role)));
    const named = buttons.filter((node) => (CLOSE.test(this.label(node).replace(/\s+/g, '')) && !(node.role === 'link' && /^x$/i.test(this.label(node)))) || /(?:^|[-_])close(?:$|[-_])/i.test(node.attrs.id || ''));
    const left = Math.min(...seen.map(({ rect }) => rect[0]));
    const right = Math.max(...seen.map(({ rect }) => rect[0] + rect[2]));
    const top = Math.min(...seen.map(({ rect }) => rect[1]));
    const far = (node, x) => Math.max(Math.abs(node.rect[0] + node.rect[2] / 2 - x), Math.abs(node.rect[1] + node.rect[3] / 2 - top));
    const nearest = (list, x) => list.sort((one, other) => far(one, x) - far(other, x))[0];
    if (named.length) return nearest(named, right);
    const inLink = (node) => node.role === 'link' || Boolean(node.parent && inLink(node.parent));
    const icons = buttons.filter((node) => {
      const [, , width, height] = node.rect;
      return !this.label(node) && width >= 10 && height >= 10 && width <= 72 && height <= 72 && Math.max(width, height) <= Math.min(width, height) * 1.6
        && !inLink(node) && !this.under([node]).some((child) => child.role === 'staticText' && /[\p{L}\p{N}]/u.test(child.name));
    });
    for (const x of [right, left]) {
      const found = nearest(icons.filter((node) => far(node, x) <= 80), x);
      if (found) return found;
    }
    return null;
  }

  // 说了关哪个，就找对得上的那层；没说，就是最上面那层。对不上时返回 null，不乱关。
  pickLayer(which = '') {
    this.popups();
    const word = squash(which).replace(/弹窗|彈窗|遮罩|弹层|浮层|对话框|窗口|页面|这个|那个|当前|关闭|的|popup|dialog|modal/g, '');
    if (!word) return this.top;
    const layers = [...this.layers].reverse();
    if (LOGIN.test(word)) return layers.find((layer) => layer.login) || null;
    const titled = layers.find((layer) => squash(layer.title).includes(word));
    if (titled) return titled;
    // “笔记”“帖子”说的是内容那层。登录弹窗里也可能有这几个字（“登录后推荐更懂你的笔记”），不能只看文字。
    if (/笔记|帖子|卡片|文章|详情|图片|视频|作品|note|post/i.test(word)) return layers.find((layer) => !layer.login) || null;
    return layers.find((layer) => this.under(layer.roots).some((node) => !node.hidden && squash(this.label(node)).includes(word))) || null;
  }

  // 屏幕上某个位置点到的是什么，旁边又有什么。没有名字的小图标也算。大得像外壳的不算。
  around(x, y, reach = 60) {
    const { top } = this.popups();
    const [, , wide, high] = this.screen || [0, 0, Infinity, Infinity];
    const found = this.nodes.filter((node) => !node.hidden && !node.off && !node.backdrop && node.rect && (!top || node.layer === top)
      && (has(node, 'actionable') || CONTROLS.has(node.role) || PICTURE.test(node.role)) && node.role !== 'form' && node.rect[2] > 0 && node.rect[3] > 0 && node.rect[2] * node.rect[3] < wide * high * (PICTURE.test(node.role) ? 1.1 : 0.4));
    const size = ({ rect }) => rect[2] * rect[3];
    const away = ({ rect }) => Math.hypot(Math.max(rect[0] - x, 0, x - rect[0] - rect[2]), Math.max(rect[1] - y, 0, y - rect[1] - rect[3]));
    const hit = found.filter((node) => away(node) === 0).sort((one, other) => size(one) - size(other))[0] || null;
    const near = found.filter((node) => away(node) > 0 && away(node) <= reach && !PICTURE.test(node.role)).sort((one, other) => away(one) - away(other));
    return { hit, near: near.slice(0, 5) };
  }

  // 密码框。填进去的内容不能出现在界面和日志里。
  isPassword(node) {
    return EDITABLE.test(node.role) && (node.attrs.type === 'password' || node.flags.includes('valueRedacted') || /密码|口令|password/i.test(`${this.label(node)} ${node.attrs.placeholder || ''}`));
  }
}

module.exports = { PageView, parseLine, isCut, SLICE_CHARS };
