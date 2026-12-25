'use strict';

// 把 WebCross 的回执、错误和主动通知整理给模型：说了什么就转什么，只去掉编号、耗时这类没用的。

// 模型用不上的：各种编号、时间、中间过程，以及它自己刚填进去的参数。
const NOISE = /^(?:pageId|fleetId|id|resolvedBy|requestedId|resolvedId|clickCount|key|modifiers|typed|length|mode|input|observation|requestedDelta|totalDelta|frameDepth|layers|resolution|openedPages|sourceEvent|browserRevision|lifecycle|taskId|requestId|opId)$|(?:At|Ms|Epoch)$/;
// 成了就不用说，没成才说。
const DONE = /^(?:success|handled|closed|switched|navigationStarted)$/;
const TEXT = 300;
const TOTAL = 800;
const clip = (text, limit) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

function strip(value) {
  if (typeof value === 'string') return value ? clip(value, TEXT) : undefined;
  if (value === null || typeof value !== 'object') return value ?? undefined;
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map(strip).filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  const kept = Object.entries(value)
    .filter(([name, item]) => !NOISE.test(name) && !(DONE.test(name) && item === true))
    .map(([name, item]) => [name, strip(item)])
    .filter(([, item]) => item !== undefined);
  return kept.length ? Object.fromEntries(kept) : undefined;
}

// 什么都不剩时返回 undefined。
function clean(value) {
  const kept = strip(value);
  const text = kept && JSON.stringify(kept);
  return text && text.length > TOTAL ? clip(text, TOTAL) : kept;
}

// 动作做完的回执，放在 receipt 里。WebCross 明说没做成的，不能算成功。
function outcome(data) {
  const receipt = clean(data);
  const refused = data?.success === false || data?.handled === false;
  return { ok: !refused, ...(refused ? { error: 'WebCross 说这一步没有做成' } : {}), ...(receipt ? { receipt } : {}) };
}

// 出错时，除了那句话，还有详细信息和它建议的做法。
function explain(err) {
  const details = clean(err?.details);
  return { ok: false, error: err?.message || String(err), ...(details ? { details } : {}), ...(err?.suggestion ? { suggestion: err.suggestion } : {}) };
}

// 要转给模型的通知。页面加载完、换网址这类太频繁，读页面时自然会看到。
const NEWS = /^(?:Page\.(?:open|close|loadFailed|crashed|recovered|dialogOpened)|Download\.(?:waiting|started|stateChanged)|File\.(?:chooserOpened|operationCompleted|operationFailed))$/;

module.exports = { NEWS, clean, explain, outcome };
