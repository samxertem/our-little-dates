// Takes the store listing pictures from the real app, with made-up dates (never ours).
// Everything lands in store/. Run with: npm run store-art
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const sharp = require('sharp');

const root = path.resolve(__dirname, '..');
const out = path.join(root, 'store');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'our-little-dates-store-'))); // a throwaway profile
app.disableHardwareAcceleration();

// css size × scale = exactly the pixels each store asks for
const DEVICES = [
  { dir: 'google-play', name: 'phone', w: 360, h: 640, scale: 3 },
  { dir: 'app-store', name: 'iphone', w: 440, h: 956, scale: 3 }, // 6.9" = 1320×2868
  { dir: 'app-store', name: 'ipad', w: 1032, h: 1376, scale: 2 }, // 13" = 2064×2752
];

// ---------- made-up photos, drawn in code ----------
const scene = (sky, body) => `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640" viewBox="0 0 640 640"><rect width="640" height="640" fill="${sky}"/>${body}</svg>`;
const PHOTOS = {
  'demo-sunset.jpg': scene('#ffc9b5', '<circle cx="320" cy="350" r="105" fill="#fff0c2"/><path d="M0 390Q160 330 330 385T640 365V640H0Z" fill="#e59aa8"/><path d="M0 480Q210 410 400 475T640 455V640H0Z" fill="#a9748c"/>'),
  'demo-cafe.jpg': scene('#f3e1d0', '<rect y="430" width="640" height="210" fill="#c99b7c"/><path d="M210 270H410V390Q410 470 310 470T210 390Z" fill="#fff"/><path d="M410 300Q480 300 475 350T405 395" fill="none" stroke="#fff" stroke-width="24"/><ellipse cx="310" cy="272" rx="100" ry="24" fill="#9b6b52"/><path d="M280 220Q260 185 285 150M340 220Q320 185 345 150" fill="none" stroke="#fff" stroke-width="12" stroke-linecap="round"/>'),
  'demo-sea.jpg': scene('#cfe8f5', '<circle cx="490" cy="140" r="62" fill="#fff3c4"/><rect y="330" width="640" height="190" fill="#8cc3dc"/><path d="M0 500Q160 465 320 500T640 490V640H0Z" fill="#f6e2bd"/><path d="M250 390H390L360 432H280Z" fill="#e88a9c"/><path d="M318 385V215L415 370Z" fill="#fff"/>'),
};

const idea = (n, title, note, extra) => ({
  id: `demo${n}`, title, note, who: 'both', tags: [], cost: 0, theme: 'gingham', stickers: [], photos: [],
  done: false, doneDate: '', memory: '', createdAt: 1767225600000 - n * 1000, ...extra,
});
const DATES = {
  version: 1, names: { a: 'mia', b: 'leo' }, settings: { season: 'spring' }, mochi: { pets: 27 },
  ideas: [
    idea(1, 'clay date', 'make each other something tiny', { who: 'a', tags: ['cozy', 'artsy'], cost: 2, theme: 'strawberry', stickers: ['heart'] }),
    idea(2, 'sunset picnic', 'blanket, strawberries, a little speaker', { tags: ['outside'], theme: 'sky', stickers: ['strawberry', 'balloon'] }),
    idea(3, 'stargazing', 'drive out of town, bring hot chocolate', { who: 'b', tags: ['outside', 'night'], cost: 1, theme: 'galaxy', stickers: ['mug'] }),
    idea(4, 'bookshop crawl', 'pick a book for each other', { who: 'a', tags: ['cozy'], cost: 1, theme: 'daisy', stickers: ['paw'] }),
    idea(5, 'pancake sunday', 'the tall fluffy ones', { who: 'b', tags: ['at home'], cost: 1, theme: 'gingham', stickers: ['smooch'] }),
    idea(6, 'cherry blossom walk', 'go early, before the crowds', { tags: ['outside'], theme: 'sakura' }),
    idea(7, 'watching the sunset', '', { done: true, doneDate: '2026-04-18', memory: 'we stayed until the very last bit of light', photos: ['demo-sunset.jpg'], theme: 'sakura', stickers: ['heart'], tags: ['outside'] }),
    idea(8, 'tiny café', '', { who: 'a', done: true, doneDate: '2026-05-09', memory: 'best hot chocolate in town', photos: ['demo-cafe.jpg'], theme: 'kitty', stickers: ['mug'], cost: 1, tags: ['cozy'] }),
    idea(9, 'day by the sea', '', { who: 'b', done: true, doneDate: '2026-06-21', memory: 'sand in absolutely everything. worth it', photos: ['demo-sea.jpg'], theme: 'pond', stickers: ['balloon'], cost: 2, tags: ['outside'] }),
  ],
};

const SHOTS = [
  ['1-wishlist', ''],
  ['2-pick-one', "document.querySelector('#pickBtn').click()", 6500],
  ['3-new-date', "[...document.querySelectorAll('#grid > *')][0].click()"],
  ['4-done', "document.querySelector('[data-tab=done]').click()"],
  ['5-book', "document.querySelector('#bookBtn').click(); setTimeout(() => document.querySelector('#bookNext').click(), 900); setTimeout(() => document.querySelector('#bookNext').click(), 2300)", 4200],
];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function shoot(win, file, w, h, scale) {
  const { data } = await win.webContents.debugger.sendCommand('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const info = await sharp(Buffer.from(data, 'base64')).removeAlpha().png().toFile(file); // the stores refuse see-through pictures
  if (info.width !== w * scale || info.height !== h * scale) throw new Error(`${file} came out ${info.width}×${info.height}`);
  console.log(`  ${path.relative(root, file)}  ${info.width}×${info.height}`);
}

async function open(w, h, scale, url) {
  const win = new BrowserWindow({ show: false, width: w, height: h, webPreferences: { offscreen: true } });
  await win.loadURL('about:blank');
  const dbg = win.webContents.debugger;
  dbg.attach('1.3');
  await dbg.sendCommand('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: scale, mobile: true });
  await dbg.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true });
  await dbg.sendCommand('Emulation.setLocaleOverride', { locale: 'en-US' });
  await win.loadURL(url);
  return win;
}

async function main() {
  const page = `file://${path.join(root, 'www', 'index.html').replace(/\\/g, '/')}`;
  const photos = {};
  for (const [name, svg] of Object.entries(PHOTOS)) {
    photos[name] = `data:image/jpeg;base64,${(await sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer()).toString('base64')}`;
  }
  const fill = `localStorage.setItem('our-little-dates', ${JSON.stringify(JSON.stringify(DATES))});
    for (const [k, v] of Object.entries(${JSON.stringify(photos)})) localStorage.setItem('our-little-dates:photo:' + k, v);`;

  for (const d of DEVICES) {
    await Promise.all(SHOTS.map(async ([name, js, ms]) => { // one window per picture, all at once
      const win = await open(d.w, d.h, d.scale, page);
      await win.webContents.executeJavaScript(`${fill} 0`);
      await win.loadURL(page);
      await wait(900);
      if (js) await win.webContents.executeJavaScript(`${js}; 0`);
      await wait(ms || 1100);
      await shoot(win, path.join(out, d.dir, `${d.name}-${name}.png`), d.w, d.h, d.scale);
      win.destroy();
    }));
  }

  // Play's wide banner, in the app's own fonts and colours
  const banner = path.join(root, 'www', 'store-banner.html');
  fs.writeFileSync(banner, `<!doctype html><meta charset="utf-8">
    <link rel="stylesheet" href="vendor/@fontsource/fredoka/600.css"><link rel="stylesheet" href="vendor/@fontsource/gaegu/700.css">
    <style>body{margin:0;width:1024px;height:500px;display:flex;align-items:center;justify-content:center;gap:52px;color:#6b4a4f;
      background:repeating-linear-gradient(0deg,rgba(243,160,182,.2) 0 32px,transparent 32px 64px),repeating-linear-gradient(90deg,rgba(243,160,182,.2) 0 32px,transparent 32px 64px),#fff6f8}
      img{width:230px;border-radius:52px;box-shadow:0 12px 30px rgba(184,96,111,.25)}
      h1{margin:0;font:600 66px Fredoka}p{margin:8px 0 0;font:700 36px Gaegu}</style>
    <img src="icon.png"><div><h1>our little dates</h1><p>a soft little board of date ideas for two</p></div>`);
  try {
    const win = await open(1024, 500, 1, `file://${banner.replace(/\\/g, '/')}`);
    await wait(700);
    await shoot(win, path.join(out, 'google-play', 'feature-graphic.png'), 1024, 500, 1);
    win.destroy();
  } finally { fs.rmSync(banner, { force: true }); }
  await sharp(path.join(root, 'icon.png')).resize(512, 512).png().toFile(path.join(out, 'google-play', 'icon-512.png'));
}

app.on('window-all-closed', () => {}); // windows come and go between pictures
app.whenReady().then(main).then(() => app.exit(0), (err) => { console.error(err); app.exit(1); });
