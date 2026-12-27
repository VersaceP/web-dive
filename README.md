<div align="center">
<img src="assets/icon.png" width="96" alt="Web dive" />

# Web dive

**说一句话，让它替你操作浏览器。**

简体中文 · [English](README.en.md)

</div>

Web dive 是一个桌面小程序：你用中文说（或打字）要做什么，它就在 [WebCross](https://www.webcrossai.cn) 浏览器里替你打开网页、查找、点击、填写和滚动，做完用语音告诉你结果。

> [!IMPORTANT]
> **Web dive 要配合 WebCross 使用。** 请先到 **[www.webcrossai.cn](https://www.webcrossai.cn)** 免费下载并安装 WebCross，再打开 Web dive。

<div align="center"><img src="docs/screenshot.png" width="320" alt="Web dive 界面" /></div>

## 特点

- **边听、边说、边操作**：它说话或操作时，你可以随时开口改主意，它会停下来做新的。
- **读的是页面结构，不是截图**：通过 WebCross 读取无障碍树（AXTree），按元素编号点击和输入，又快又准。
- **长任务不忘事**：对话快满时，先把你的原话、做过的操作和当前页面交接给模型，再压缩。
- **两种语音模型**：推荐用 Gemini Live 1（默认），也可以在设置里换成 Boson Higgs Realtime 1.5。思考强度也在设置里调：Gemini 有四档，默认“中”；Higgs 只有开和关，默认开。
- **密钥只留在本机**：不发给界面，也不写进日志。

## 下载安装

### 第一步：安装 WebCross

Web dive 负责听你说话和决定怎么做，真正打开和操作网页的是 WebCross 浏览器，没有它就用不了。

👉 **[下载 WebCross](https://www.webcrossai.cn/zh/download)**（支持 Windows 10 / 11 64 位，和 macOS 13 以上的 Apple 芯片）

### 第二步：安装 Web dive

到 [Releases](../../releases/latest) 下载对应的文件：

| 系统 | 文件 |
|---|---|
| Windows 10 / 11（64 位） | `Web-dive-2.0.2.exe` |
| macOS 13 以上，Apple 芯片（M 系列） | `Web-dive-2.0.2-mac-arm64.dmg` |

- **Windows**：便携版，双击就能用。没有代码签名，第一次打开如果出现 SmartScreen 提示，点“更多信息 → 仍要运行”。
- **macOS**：只支持 Apple 芯片，不支持 Intel。打开 dmg，把 Web dive 拖进“应用程序”。程序没有经过 Apple 公证，第一次会被拦下；到“系统设置 → 隐私与安全性”里点“仍要打开”。

> macOS 版是 1.9.8 新增的，主要的使用和测试都在 Windows 上进行，遇到问题欢迎提 Issue。

## 开始使用

1. **先启动 WebCross。** 还没装的话，到 [www.webcrossai.cn](https://www.webcrossai.cn) 下载。Web dive 会自动连接；端口不对时，在“设置 → WebCross 端口”里改，并点“检测连接”。
2. **填写语音模型的密钥。** 点右上角的模型名称打开设置：
   - **Gemini Live 1（推荐）**：实际使用中，操作网页的效果更好。密钥在 [Google AI Studio](https://aistudio.google.com/apikey) 获取。Windows 上也会自动读取系统环境变量 `GEMINI_API_KEY`。
   - Higgs Realtime 1.5（备选）：密钥在 [Boson AI](https://www.boson.ai/workspace/api-key) 获取。
3. **点麦克风，直接说。** 例如：
   - “打开大众点评找找合适餐厅”
   - “浏览小红书笔记挑选合适的粉底液”
   - “打开 12306，看看元旦去杭州的火车票”

需要停下时，直接说新的要求，或者点“停止”、按 Esc。

语音服务由 Google 或 Boson 提供，按它们的标准收费。需要代理时，打开系统代理即可（例如 Clash 的“系统代理”）。

## 工作原理

```text
 你 ──语音/文字──▶ Web dive ──▶ 语音模型（Gemini Live 1 / Higgs Realtime 1.5）
                     │  ▲              决定下一步做什么
            点击、输入 │  │ 页面结构、操作结果
                     ▼  │
                 WebCross 浏览器（本机，WebSocket 长连接）
```

- 模型常用 9 个工具：打开网页、读页面、查找、点击、输入、按键、滚动、返回、标签页。有先后的几步可以写成一张清单一次发来，程序从上到下做，有一步没做成就停下。上传、下载、拖动、截图等不常用的动作合并在一个入口里，用到时才展开说明，让每次回复更快。
- 页面内容按原文切片交给模型，程序不改字、不删行。
- 操作一做完就把结果交给模型；它正在说话时会停下来，马上接着做。

## 隐私

- 你的声音、文字和它读到的页面内容，会发送给你选择的语音模型服务商。
- 密钥、设置保存在本机：Windows 是 `%APPDATA%\Web dive`，macOS 是 `~/Library/Application Support/Web dive`。
- 运行日志、对话记录、运行记录和最近 12 次读到的页面也只存在本机。Windows 上在 exe 旁边，macOS 上在上面那个文件夹里。密码和长号码在日志里只记字数，但里面有你说过的话和看过的网页，发给别人之前请先看一眼。
- “Web dive 运行记录”按会话保存每一步操作和当时的页面原文，可以交给 Claude Code、Codex 编写 WebCross workflow。交出去时，里面的网页内容也会发给对应的服务商。
- 付款、提交订单这类操作，请自己核对后再确认。

## 从源码运行

需要 Node.js 22 或更高版本。

```bash
npm install
npm run desktop     # 桌面版
npm start           # 网页版，打开 http://localhost:8787
```

其他配置（模型、音色、代理等）都是环境变量，见 [`.env.example`](.env.example)。

### 打包

```bash
npm run dist:win    # Windows 便携版，Windows、macOS、Linux 上都能打
npm run dist:mac    # macOS dmg（Apple 芯片），只能在 macOS 上打
```

推送 `v` 开头的标签（例如 `v2.0.2`）后，GitHub Actions 会自动打好两个系统的安装包，并放到 Releases。

### 目录

| 目录 | 内容 |
|---|---|
| `electron/` | 桌面版入口：窗口、权限、日志、代理 |
| `public/` | 界面 |
| `src/session.js` | 任务流程：打断、停止、旁白、完成判断 |
| `src/gemini.js`、`src/higgs.js` | 两种语音模型的接入 |
| `src/webcross*.js`、`src/browser.js` | 连接 WebCross，执行页面操作 |
| `src/page.js` | 解析无障碍树、切片、识别弹窗 |
| `src/tools.js`、`src/actions.js`、`src/steps.js` | 提示词，以及给模型的工具 |
| `src/handover.js` | 长对话压缩前的交接 |
