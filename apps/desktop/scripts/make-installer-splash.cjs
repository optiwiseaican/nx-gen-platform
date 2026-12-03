// Draws build/installer-splash.bmp, the picture NxGen-Setup.exe shows while it unpacks (before the Smart
// Installer window opens). Run when the wording or colours change:  npx electron scripts/make-installer-splash.cjs
// NSIS wants a plain 24-bit BMP, which is written here by hand from the rendered pixels.
const { app, BrowserWindow } = require('electron');
const { writeFileSync } = require('fs');
const { join } = require('path');

const W = 520;
const H = 300;
const html = `<!doctype html><html><body style="margin:0;width:${W}px;height:${H}px;background:#0f1d3d;color:#fff;font-family:'Segoe UI',system-ui,-apple-system,Arial,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;overflow:hidden">
<div style="font-size:54px;font-weight:800;letter-spacing:-1px">Nx<span style="color:#7da2ff">Gen</span></div>
<div style="font-size:17px;margin-top:2px;color:#dfe8ff">Smart Installer</div>
<div style="font-size:14px;margin-top:38px;color:#b8c4e0">Preparing the NxGen Smart Installer…</div>
<div style="font-size:12px;margin-top:6px;color:#8492b5">Unpacking the installation package. This can take a minute.</div>
</body></html>`;

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: W, height: H, show: false, frame: false, useContentSize: true, webPreferences: { offscreen: true } });
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  await new Promise((r) => setTimeout(r, 600));
  const image = (await win.webContents.capturePage()).resize({ width: W, height: H });
  const bgra = image.toBitmap();
  const { width, height } = image.getSize();
  const row = Math.ceil((width * 3) / 4) * 4;
  const out = Buffer.alloc(54 + row * height);
  out.write('BM', 0);
  out.writeUInt32LE(out.length, 2);
  out.writeUInt32LE(54, 10);
  out.writeUInt32LE(40, 14);
  out.writeInt32LE(width, 18);
  out.writeInt32LE(height, 22); // positive: rows bottom-up
  out.writeUInt16LE(1, 26);
  out.writeUInt16LE(24, 28);
  out.writeUInt32LE(row * height, 34);
  out.writeInt32LE(2835, 38);
  out.writeInt32LE(2835, 42);
  for (let y = 0; y < height; y++) {
    const dst = 54 + (height - 1 - y) * row;
    for (let x = 0; x < width; x++) bgra.copy(out, dst + x * 3, (y * width + x) * 4, (y * width + x) * 4 + 3);
  }
  const file = join(__dirname, '..', 'build', 'installer-splash.bmp');
  writeFileSync(file, out);
  console.log(`Wrote ${file} (${width}×${height})`);
  app.quit();
});
