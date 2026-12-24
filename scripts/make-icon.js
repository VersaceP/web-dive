'use strict';

// 从同一份图形生成 public/mark.svg、assets/icon.png 和 assets/icon.ico。
// 用法：npx electron scripts/make-icon.js
// 图形：白色的 W 是张开手臂往下跳的人，也是一段声波；橙色的圆是头。

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const root = path.join(__dirname, '..');
const EMBER = '#ff6a1a';
const WHITE = '#f2f3f4';
const SIZES = [16, 24, 32, 48, 64, 128, 256];

const figure = (stroke, head) =>
  `<path d="M6.5 19.5L15.5 43.5Q20 54 25.5 44.5L32 34.5L38.5 44.5Q44 54 48.5 43.5L57.5 19.5" fill="none" stroke="${WHITE}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" />
  <circle cx="32" cy="16.5" r="${head}" fill="${EMBER}" />`;

// 小图标单独加粗、放大，缩小后才看得清。
function tile(size) {
  const [scale, stroke, head] = size <= 24 ? [0.96, 9.5, 8.5] : size <= 48 ? [0.9, 9, 8.2] : [0.84, 8.5, 8];
  const move = (32 - 32 * scale).toFixed(2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#000" /><g transform="translate(${move} ${move}) scale(${scale})">${figure(stroke, head)}</g></svg>`;
}

function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let at = head.length;
  images.forEach(({ size, png }, index) => {
    const row = 6 + 16 * index;
    head.writeUInt8(size % 256, row);
    head.writeUInt8(size % 256, row + 1);
    head.writeUInt16LE(1, row + 4);
    head.writeUInt16LE(32, row + 6);
    head.writeUInt32LE(png.length, row + 8);
    head.writeUInt32LE(at, row + 12);
    at += png.length;
  });
  return Buffer.concat([head, ...images.map(({ png }) => png)]);
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false });
  await win.loadURL('data:text/html,<body>');
  const draw = async (size) => {
    const url = await win.webContents.executeJavaScript(`(async () => {
      const image = new Image();
      image.src = 'data:image/svg+xml;base64,${Buffer.from(tile(size)).toString('base64')}';
      await image.decode();
      const canvas = Object.assign(document.createElement('canvas'), { width: ${size}, height: ${size} });
      canvas.getContext('2d').drawImage(image, 0, 0, ${size}, ${size});
      return canvas.toDataURL('image/png');
    })()`);
    return Buffer.from(url.split(',')[1], 'base64');
  };
  const images = [];
  for (const size of SIZES) images.push({ size, png: await draw(size) });
  fs.writeFileSync(path.join(root, 'assets', 'icon.ico'), ico(images));
  fs.writeFileSync(path.join(root, 'assets', 'icon.png'), await draw(512));
  // 界面本来就是黑底，标题栏里只放图形，不带方块。
  fs.writeFileSync(path.join(root, 'public', 'mark.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 6 64 50">\n  ${figure(9, 8.2)}\n</svg>\n`);
  app.exit(0);
});
