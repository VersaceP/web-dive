'use strict';

// 有先后的几步，写在一张清单里一次发过来。
//
// 开着思考时，Gemini 会把同时想做的几步各发一条消息，先后常常是乱的，消息上也没有序号可认；
// “前面没做成，后面就停”也管不到分开的几条。放进一张清单，先后就不会乱。
// 清单由 session.js 拆开，一步一步做，所以界面、日志和运行记录里看到的还是每一步本身。

const { ACTIONS } = require('./actions');

const NAME = 'in_order';
const ACTION_NAMES = new Set(ACTIONS.map(({ name }) => name));
// 入口 more 里的动作，只把常要和别的步骤连着做的列给模型；写了别的也照做。
const LISTED = ['input_select', 'input_move'];
const EXAMPLE = '{"steps":[{"tool":"click","ref":"n_…"},{"tool":"type_text","ref":"n_…","text":"…"}]}';

// 每一步的参数和单独调用那个工具时一样，这里只列名字和类型。
function orderTool(tools) {
  const parts = [...tools, ...ACTIONS.filter(({ name }) => LISTED.includes(name))];
  const fields = {};
  for (const { parameters } of parts) {
    for (const [name, { type, items }] of Object.entries(parameters.properties)) fields[name] ||= { type, ...(items ? { items } : {}) };
  }
  return {
    name: NAME,
    description: 'Do several steps one after another, in the order listed. It stops at the first step that fails and tells you which steps were done. Each step takes the same arguments as that tool.',
    parameters: {
      type: 'OBJECT',
      properties: {
        steps: {
          type: 'ARRAY',
          items: { type: 'OBJECT', properties: { tool: { type: 'STRING', enum: parts.map(({ name }) => name) }, ...fields }, required: ['tool'] },
        },
      },
      required: ['steps'],
    },
    // 清单写对了会先被拆开，走不到这里。
    run: () => ({ ok: false, error: `没有执行：steps 里要写明每一步，照这个样子写：${EXAMPLE}` }),
  };
}

const parsed = (value) => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

// 一步 → 一次工具调用。参数直接写在这一步里，或者放在 args 里，都认。
function toCall(step) {
  const { tool, name, args, ...rest } = parsed(step) || {};
  const called = String(tool || name || (ACTION_NAMES.has(rest.action) ? 'more' : ''));
  const inner = parsed(args);
  const given = { ...rest, ...(inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : {}) };
  return ACTION_NAMES.has(called) ? { name: 'more', args: { action: called, args: given } } : { name: called, args: given };
}

// 清单里的每一步。不是清单，或者没写步骤，就是它自己这一步。
function stepsOf({ id, name, args }) {
  const listed = name === NAME ? parsed(args?.steps) : null;
  if (!Array.isArray(listed) || !listed.length) return [{ id, name, args }];
  return listed.map((step, i) => ({ id: `${id}.${i + 1}`, ...toCall(step) }));
}

module.exports = { NAME, orderTool, stepsOf };
