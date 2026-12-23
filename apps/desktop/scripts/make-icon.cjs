// Draws the app icon (assets/icon.png, 1024 px) from the web app's mark, on the macOS icon grid:
// an 824 px rounded square with a soft shadow. Run with Electron: npx electron scripts/make-icon.cjs
// then scripts/build.ts turns it into assets/icon.icns with sips and iconutil.
const { app, BrowserWindow } = require("electron");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const mark = readFileSync(join(__dirname, "../../factory-ui/public/loxomi-l-black.png")).toString("base64");
const html = `<canvas id=c width=1024 height=1024></canvas><script>
const c = document.getElementById("c"), g = c.getContext("2d");
const img = new Image();
img.onload = () => {
  const x = 100, y = 100, s = 824, r = 185;
  const shape = () => { g.beginPath(); g.roundRect(x, y, s, s, r); };
  g.save(); g.shadowColor = "rgba(0,0,0,0.28)"; g.shadowBlur = 28; g.shadowOffsetY = 12;
  shape(); g.fillStyle = "#fff"; g.fill(); g.restore();
  const grad = g.createLinearGradient(0, y, 0, y + s);
  grad.addColorStop(0, "#ffffff"); grad.addColorStop(1, "#ecece9");
  shape(); g.fillStyle = grad; g.fill();
  g.save(); shape(); g.clip();
  // The mark has generous white margins; draw it so the strokes fill about 60% of the square.
  const m = 760; g.drawImage(img, 512 - m / 2 + 14, 512 - m / 2 + 10, m, m);
  g.restore();
  window.done = c.toDataURL("image/png");
};
img.src = "data:image/png;base64,${mark}";
</script>`;
app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: false, width: 1024, height: 1024, webPreferences: { offscreen: true } });
  await w.loadURL("data:text/html;base64," + Buffer.from(html).toString("base64"));
  let url = "";
  for (let i = 0; i < 100 && !url; i++) {
    url = await w.webContents.executeJavaScript("window.done || ''");
    if (!url) await new Promise(r => setTimeout(r, 50));
  }
  writeFileSync(join(__dirname, "../assets/icon.png"), Buffer.from(url.slice(22), "base64"));
  console.log("wrote assets/icon.png");
  app.quit();
});
