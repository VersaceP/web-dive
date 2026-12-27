<div align="center">
<img src="assets/icon.png" width="96" alt="Web dive" />

# Web dive

**Say it, and it drives the browser for you.**

[简体中文](README.md) · English

</div>

Web dive is a small desktop app. Tell it what you want, by voice or by typing, and it opens pages, searches, clicks, fills in forms and scrolls for you in the [WebCross](https://www.webcrossai.cn) browser, then tells you the result out loud.

> [!IMPORTANT]
> **Web dive works together with WebCross.** Download and install WebCross for free from **[www.webcrossai.cn](https://www.webcrossai.cn)** first, then open Web dive.

<div align="center"><img src="docs/screenshot.png" width="320" alt="Web dive window" /></div>

> The interface, the prompts and the spoken replies are in Chinese.

## Features

- **Listens, talks and acts at the same time.** Change your mind while it is speaking or working, and it stops and does the new thing.
- **Reads page structure, not screenshots.** It gets the accessibility tree from WebCross and clicks or types by element id, which is fast and precise.
- **Keeps track of long tasks.** Before a long conversation is compressed, your own words, the steps taken and the current page are handed over to the model.
- **Two voice models.** Gemini Live 1 is recommended and used by default. You can switch to Boson Higgs Realtime 1.5 in the settings. Thinking is adjustable there too: four levels for Gemini (medium by default), on or off for Higgs (on by default).
- **Keys stay on your computer.** They are never sent to the interface or written to the logs.

## Install

### Step 1: install WebCross

Web dive listens to you and decides what to do. The WebCross browser is what actually opens and operates the pages, so Web dive cannot work without it.

👉 **[Download WebCross](https://www.webcrossai.cn/en/download)** (Windows 10 / 11 64-bit, or macOS 13 and later on Apple silicon)

### Step 2: install Web dive

Download the file for your system from [Releases](../../releases/latest):

| System | File |
|---|---|
| Windows 10 / 11 (64-bit) | `Web-dive-2.0.2.exe` |
| macOS 13 or later, Apple silicon (M series) | `Web-dive-2.0.2-mac-arm64.dmg` |

- **Windows:** a portable app, just double-click it. It is not code-signed, so if SmartScreen appears the first time, choose "More info", then "Run anyway".
- **macOS:** Apple silicon only; Intel Macs are not supported. Open the dmg and drag Web dive to Applications. The app is not notarized by Apple, so macOS blocks it the first time. Go to System Settings, Privacy & Security, and choose "Open Anyway".

> macOS support is new in 1.9.8. Most use and testing happens on Windows, so please open an issue if something goes wrong.

## Getting started

1. **Start WebCross first.** If you don't have it yet, get it from [www.webcrossai.cn](https://www.webcrossai.cn). Web dive connects to it automatically. If the port is different, change it under Settings → WebCross port (设置 → WebCross 端口) and run the connection check.
2. **Add a key for the voice model.** Click the model name at the top right to open the settings.
   - **Gemini Live 1 (recommended):** it has worked better for operating web pages in our use. Get a key from [Google AI Studio](https://aistudio.google.com/apikey). On Windows, the `GEMINI_API_KEY` system environment variable is also picked up automatically.
   - Higgs Realtime 1.5 (alternative): get a key from [Boson AI](https://www.boson.ai/workspace/api-key).
3. **Click the microphone and talk.** For example:
   - “打开大众点评找找合适餐厅” (open Dianping and find a good restaurant)
   - “浏览小红书笔记挑选合适的粉底液” (browse Xiaohongshu posts and pick a foundation)
   - “打开 12306，看看元旦去杭州的火车票” (check train tickets to Hangzhou for New Year's Day on 12306)

To stop it, just say something new, click the stop button (停止), or press Esc.

The voice services are run by Google and Boson and are billed at their rates. If you need a proxy, turn on your system proxy.

## How it works

```text
 You ──voice/text──▶ Web dive ──▶ Voice model (Gemini Live 1 / Higgs Realtime 1.5)
                       │  ▲             decides the next step
          clicks, typing │  │ page structure, results
                       ▼  │
                   WebCross browser (on your computer, over WebSocket)
```

- The model has 9 everyday tools: open a page, read, find, click, type, press a key, scroll, go back, and manage tabs. Steps that depend on order can be sent as one list: Web dive does them from top to bottom and stops at the first one that fails. Rarer actions such as uploads, downloads, dragging and screenshots sit behind a single entry and are only described when needed, which keeps replies fast.
- Page content reaches the model as it is, cut into slices. The app does not reword it or drop lines.
- Each result goes to the model as soon as a step is done. If the model is still talking, it stops and carries on with the task.

## Privacy

- Your voice, your text and the page content it reads are sent to the voice model provider you choose.
- Keys and settings are stored on your computer: `%APPDATA%\Web dive` on Windows, `~/Library/Application Support/Web dive` on macOS.
- Logs, conversation records, run records and the last 12 pages it read are also kept only on your computer: next to the exe on Windows, in the folder above on macOS. Passwords and long numbers are logged only as a character count, but the logs do contain what you said and pages you visited, so check them before sharing.
- The `Web dive 运行记录` folder keeps every step and the raw page content for each session, so you can hand it to Claude Code or Codex to write WebCross workflows. Doing so also sends that page content to their provider.
- Check payments and orders yourself before you confirm them.

## Run from source

You need Node.js 22 or later.

```bash
npm install
npm run desktop     # desktop app
npm start           # web version at http://localhost:8787
```

Other options (model, voice, proxy and so on) are environment variables. See [`.env.example`](.env.example).

### Build the installers

```bash
npm run dist:win    # portable Windows app; works on Windows, macOS and Linux
npm run dist:mac    # macOS dmg for Apple silicon; only works on macOS
```

Pushing a tag that starts with `v`, such as `v2.0.2`, makes GitHub Actions build the installers for both systems and attach them to a release.

### Layout

| Path | What it does |
|---|---|
| `electron/` | Desktop entry point: window, permissions, logs, proxy |
| `public/` | Interface |
| `src/session.js` | Task flow: interruptions, stopping, narration, deciding when a task is done |
| `src/gemini.js`, `src/higgs.js` | The two voice models |
| `src/webcross*.js`, `src/browser.js` | WebCross connection and page actions |
| `src/page.js` | Parses the accessibility tree, slices it, detects pop-ups |
| `src/tools.js`, `src/actions.js`, `src/steps.js` | The prompt and the tools given to the model |
| `src/handover.js` | Handover before a long conversation is compressed |
