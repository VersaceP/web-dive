'use strict';

// Gemini 的对话太长时，服务端直接删掉最早的内容，不写摘要，也不通知。
// 这里把必须记住的事实记下来，在它删之前交给模型：用户的原话、做过的操作、正在做的事、页面现在的样子。
// 全部是程序记录的事实，不让模型总结：不多等一次模型，也不会编。

// 只是看，没有改变页面的操作，做成了不用记。
const LOOKS = new Set(['read_page', 'find', 'page_screenshot', 'dom_get_img', 'download_list']);
const WORDS_LIMIT = 4000;
const STEPS_EACH = 8;
const ENDED = { interrupted: '没做完，用户又说了新的话', stopped: '用户点了停止', paused: '原地打转，暂停下来问用户', loop: '原地打转，停下了', stalled: '没有下文，停下了', disconnected: '断开了' };

class Handover {
  constructor() {
    this.clear();
  }

  clear() {
    this.turns = [];
  }

  turn(id) {
    let turn = this.turns.find((item) => item.id === id);
    if (!turn) this.turns.push((turn = { id, said: '', steps: [], reply: '', end: '' }));
    return turn;
  }

  said(id, text) {
    this.turn(id).said = text;
  }

  step(id, name, detail, result) {
    if (result.ok === false) this.turn(id).steps.push(`${name} ${detail}（没做成：${String(result.error || '').slice(0, 80)}）`);
    else if (!LOOKS.has(name)) this.turn(id).steps.push(`${name} ${detail}`.trim());
  }

  replied(id, text) {
    const turn = this.turn(id);
    turn.reply = `${turn.reply}${text}`.slice(0, 200);
  }

  ended(id, reason) {
    this.turn(id).end = ENDED[reason] || '';
  }

  // 原话一字不改。太长时先略去较早的操作和答复，还不够才略去中间的几句，第一句和最近的一直留着。
  words(turns) {
    const line = ({ said, steps, reply, end }, full) => [
      `- ${said || '（没有识别出文字）'}`,
      ...(full && steps.length ? [`  做了：${steps.length > STEPS_EACH ? `（前面 ${steps.length - STEPS_EACH} 步略）` : ''}${steps.slice(-STEPS_EACH).join('；')}`] : []),
      ...(full && reply ? [`  你的答复：${reply}`] : []),
      ...(full && end ? [`  结果：${end}`] : []),
    ].join('\n');
    const kept = [];
    let size = 0;
    let full = true;
    const [first, ...later] = turns;
    if (!first) return '';
    size += line(first, false).length;
    let missing = later.length;
    for (const turn of [...later].reverse()) {
      if (full && size + line(turn, true).length > WORDS_LIMIT / 2) full = false;
      const text = line(turn, full);
      if (size + text.length > WORDS_LIMIT) break;
      kept.unshift(text);
      size += text.length;
      missing -= 1;
    }
    return [line(first, size < WORDS_LIMIT / 2), ...(missing ? [`（中间 ${missing} 句略）`] : []), ...kept].join('\n');
  }

  render(page) {
    const turns = this.turns.filter(({ said, steps }) => said || steps.length);
    const now = turns.at(-1);
    return [
      '较早的对话会被删掉，这是到现在为止的记录。',
      ...(turns.length > 1 ? ['## 用户之前说的（原话，从早到晚）', this.words(turns.slice(0, -1))] : []),
      ...(now ? ['## 正在做的（用户原话）', this.words([now])] : []),
      ...(page ? ['## 现在的页面', `${page.title} ${page.url}`.trim(), `看得见、能点或能填的（原文${page.left ? `，前面还有 ${page.left} 行没列` : ''}）：`, page.text] : []),
    ].join('\n');
  }
}

module.exports = { Handover };
