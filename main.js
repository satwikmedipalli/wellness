// Wellness — Electron main process
// Stores everything in one JSON file in the app's data folder and
// fires a Mac notification when a block with an alert starts.
const { app, BrowserWindow, ipcMain, Notification, nativeTheme, shell, powerSaveBlocker, powerMonitor, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const updater = require('./updater');

const DATA_FILE = () => path.join(app.getPath('userData'), 'wellness-data.json');
let win = null;
// Alerts already shown, kept on disk so a restart never repeats one: "YYYY-MM-DD|blockId", "due|card|YYYY-MM-DD|kind"
const FIRED_FILE = () => path.join(app.getPath('userData'), 'alerts-fired.json');
let fired = null;
function firedSet() {
  if (fired) return fired;
  try { fired = new Set(JSON.parse(fs.readFileSync(FIRED_FILE(), 'utf8'))); } catch { fired = new Set(); }
  return fired;
}
function markFired(id) {
  const s = firedSet(); s.add(id);
  const cutoff = localDateKey(new Date(Date.now() - 5 * 864e5));
  const keep = [...s].filter((k) => { const d = (k.match(/\d{4}-\d{2}-\d{2}/) || [''])[0]; return !d || d >= cutoff; });
  fired = new Set(keep);
  try { fs.writeFileSync(FIRED_FILE(), JSON.stringify(keep)); } catch {}
}
const LATE_MIN = 15; // an alert still shows if the Mac was asleep or busy at the start, up to 15 minutes late
const live = new Set(); // keep shown notifications referenced so macOS doesn't drop them

function readData() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE(), 'utf8')); } catch { return null; }
}

function writeData(data) {
  const file = DATA_FILE();
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#131714' : '#EFF0EA',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.loadFile(updater.entry());
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
}

// ---- notifications -------------------------------------------------------
function pad(n) { return String(n).padStart(2, '0'); }
function localDateKey(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }

function notify(title, body) {
  if (!Notification.isSupported()) return false;
  const n = new Notification({ title, body, silent: false });
  live.add(n);
  const done = () => live.delete(n);
  n.on('click', () => { done(); if (win && !win.isDestroyed()) { win.show(); win.focus(); } else { createWindow(); } });
  n.on('close', done);
  setTimeout(done, 10 * 60 * 1000);
  n.show();
  return true;
}
const toMin = (hm) => { const [h, m] = hm.split(':').map(Number); return h * 60 + m; };

function checkAlerts() {
  const data = readData();
  if (!data) return;
  const now = new Date();
  const key = localDateKey(now);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const day = data.days && data.days[key];
  if (day && day.blocks) {
    for (const b of day.blocks) {
      if (!b.alert || !b.start || !/^\d{2}:\d{2}$/.test(b.start)) continue;
      const id = key + '|' + b.id;
      if (firedSet().has(id)) continue;
      const late = nowMin - toMin(b.start);
      if (late < 0 || late > LATE_MIN) continue;
      markFired(id);
      const time = formatTime(b.start) + (b.end ? ' – ' + formatTime(b.end) : '');
      const body = (b.kind === 'choice' ? time + ' · pick what you’ll do' : time) + (late >= 2 ? ` · started ${late} min ago` : '');
      notify(b.title || 'Wellness', body);
    }
  }
  checkCardDues(data, now, key, nowMin);
}

// Credit card due dates: data.cardDues = { "<card>": { day, remind, paidFor } }. From 9 AM, a reminder
// `remind` days before the due date and one on the day, unless that due date is marked paid.
function nextDue(day, key) {
  const [y, m] = key.split('-').map(Number);
  const at = (yy, mm) => { const last = new Date(yy, mm, 0).getDate(); return yy + '-' + pad(mm) + '-' + pad(Math.min(day, last)); };
  const here = at(y, m);
  return here >= key ? here : (m === 12 ? at(y + 1, 1) : at(y, m + 1));
}
function daysBetween(a, b) { return Math.round((new Date(b + 'T12:00:00') - new Date(a + 'T12:00:00')) / 864e5); }
function checkCardDues(data, now, key, nowMin) {
  const dues = data.cardDues || {};
  if (nowMin < 9 * 60) return;
  for (const [card, c] of Object.entries(dues)) {
    if (!c || !(c.day >= 1 && c.day <= 31)) continue;
    const due = nextDue(+c.day, key);
    if (c.paidFor === due) continue;
    const left = daysBetween(key, due), remind = c.remind == null ? 3 : +c.remind;
    const kind = left === 0 ? 'today' : left === remind ? 'before' : null;
    if (!kind) continue;
    const id = 'due|' + card + '|' + key + '|' + kind;
    if (firedSet().has(id)) continue;
    markFired(id);
    notify(left === 0 ? `${card} payment due today` : `${card} payment due in ${left} day${left === 1 ? '' : 's'}`,
      left === 0 ? 'Pay it today to avoid a late fee and interest.' : `Due ${new Date(due + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}.`);
  }
}

function formatTime(hm) {
  const [h, m] = hm.split(':').map(Number);
  const ap = h >= 12 ? 'PM' : 'AM';
  const h12 = ((h + 11) % 12) + 1;
  return h12 + ':' + pad(m) + ' ' + ap;
}


// ---- menu bar -------------------------------------------------------------
// Shows the current block and time left next to the clock; the menu lists today's blocks and food totals.
let tray = null;
function showWindow(then) {
  if (!win || win.isDestroyed()) createWindow();
  win.show(); win.focus();
  if (then) { if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => setTimeout(then, 400)); else then(); }
}
function blockEndMin(blocks, i) {
  const b = blocks[i];
  if (b.end && /^\d{2}:\d{2}$/.test(b.end)) return toMin(b.end);
  for (let j = i + 1; j < blocks.length; j++) if (blocks[j].start) return toMin(blocks[j].start);
  return toMin(b.start) + 60;
}
const dur = (m) => { m = Math.max(0, Math.round(m)); const h = Math.floor(m / 60), mm = m % 60; return h ? h + 'h' + (mm ? ' ' + mm + 'm' : '') : mm + 'm'; };
function updateTray() {
  if (!tray) return;
  const data = readData() || {};
  const now = new Date(), key = localDateKey(now), t = now.getHours() * 60 + now.getMinutes();
  const day = data.days && data.days[key];
  const items = [];
  let title = '';
  if (day && Array.isArray(day.blocks) && day.blocks.length) {
    let cur = null, next = null;
    day.blocks.forEach((b, i) => {
      if (!b.start || !/^\d{2}:\d{2}$/.test(b.start)) return;
      const s = toMin(b.start), e = blockEndMin(day.blocks, i);
      if (s <= t && t < e && !cur) cur = { b, e };
      if (s > t && !next) next = b;
    });
    if (cur) title = (cur.b.title || 'Block') + ' · ' + dur(cur.e - t) + ' left';
    else if (next) title = 'Next: ' + (next.title || 'Block') + ' ' + formatTime(next.start);
    else title = 'Day done';
    items.push({ label: (day.planName || 'Today') + ' · ' + day.blocks.filter((b) => day.done && day.done[b.id]).length + ' of ' + day.blocks.length + ' done', enabled: false });
    day.blocks.forEach((b) => items.push({ label: (b.start ? formatTime(b.start) + '  ' : '') + (b.title || 'Untitled') + (day.choices && day.choices[b.id] ? ' · ' + day.choices[b.id] : ''), type: 'checkbox', checked: !!(day.done && day.done[b.id]), enabled: false }));
  } else items.push({ label: 'No plan today', enabled: false });
  const foods = (data.foods || []).filter((f) => f.date === key);
  const cal = foods.reduce((a, f) => a + (+f.cal || 0), 0), p = foods.reduce((a, f) => a + (+f.p || 0), 0);
  const burn = data.burns && data.burns[key], target = (data.settings && +data.settings.proteinTarget) || 70;
  items.push({ type: 'separator' });
  items.push({ label: 'Eaten ' + Math.round(cal).toLocaleString('en-US') + (burn != null ? ' · Burned ' + Math.round(burn).toLocaleString('en-US') + ' · Deficit ' + Math.round(burn - cal).toLocaleString('en-US') : ''), enabled: false });
  items.push({ label: 'Protein ' + Math.round(p) + ' of ' + target + ' g', enabled: false });
  items.push({ type: 'separator' });
  items.push({ label: 'Open Wellness', click: () => showWindow() });
  items.push({ label: 'Quick add…', accelerator: 'Command+K', click: () => showWindow(() => win.webContents.send('cmd:open')) });
  items.push({ type: 'separator' });
  items.push({ label: 'Quit Wellness', role: 'quit' });
  tray.setTitle(title.length > 34 ? title.slice(0, 33) + '…' : title);
  tray.setToolTip('Wellness');
  tray.setContextMenu(Menu.buildFromTemplate(items));
}
function startTray() {
  try { tray = new Tray(nativeImage.createEmpty()); updateTray(); setInterval(updateTray, 30 * 1000); } catch {}
}

async function runUpdateCheck() {
  const r = await updater.check();
  if (r.status === 'updated' && win && !win.isDestroyed()) win.webContents.send('update:ready', r);
  return r;
}

// ---- app lifecycle -------------------------------------------------------
app.setName('Wellness');

app.whenReady().then(() => {
  ipcMain.handle('data:load', () => readData());
  ipcMain.handle('data:save', (_e, data) => { writeData(data); setTimeout(updateTray, 200); return true; });
  ipcMain.handle('app:setOpenAtLogin', (_e, on) => { app.setLoginItemSettings({ openAtLogin: !!on }); return app.getLoginItemSettings().openAtLogin; });
  ipcMain.handle('app:getOpenAtLogin', () => app.getLoginItemSettings().openAtLogin);
  ipcMain.handle('app:testNotification', () => {
    return notify('Wellness', 'Notifications are working.');
  });

  ipcMain.handle('update:info', () => updater.info());
  ipcMain.handle('update:set', (_e, cfg) => updater.setConfig(cfg || {}));
  ipcMain.handle('update:check', () => runUpdateCheck());
  ipcMain.handle('update:reload', () => { if (win) win.loadFile(updater.entry()); return true; });

  createWindow();
  startTray();

  // look for new versions on GitHub shortly after launch, then every 3 hours
  setTimeout(runUpdateCheck, 8 * 1000);
  setInterval(runUpdateCheck, 3 * 60 * 60 * 1000);

  // check every 15 seconds so an alert lands within the right minute
  setInterval(checkAlerts, 15 * 1000);
  checkAlerts();
  // Keep macOS App Nap from slowing the alert timer while Wellness is in the background,
  // and check right away when the Mac wakes up.
  try { powerSaveBlocker.start('prevent-app-suspension'); } catch {}
  powerMonitor.on('resume', () => setTimeout(checkAlerts, 3000));
  powerMonitor.on('unlock-screen', () => setTimeout(checkAlerts, 1000));

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

// On the Mac, closing the window keeps Wellness running so alerts still fire.
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
