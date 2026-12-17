// مسیر: desktop/main.js
// نرم‌افزار ویندوز «پنل پرند» (فاز ۱۳؛ بخش ۲۰.۴ سند راهبردی): پنل ادمین سایت را در یک پنجره‌ی همیشه‌باز نشان می‌دهد.
// ویژگی‌ها: اجرای تک‌نسخه‌ای، سینی سیستم (بستن پنجره = رفتن به سینی)، شروع خودکار با ویندوز (قابل خاموش‌کردن)،
// پخش صدا بدون کلیک، بدون کندشدن تایمرها در پس‌زمینه، اعلان ویندوز + چشمک نوار وظیفه + عدد روی آیکون برای سفارش تازه،
// پرسیدن آدرس سایت در اولین اجرا، و صفحه‌ی «آفلاین» با تلاش دوباره‌ی خودکار.
// این برنامه فقط پوسته است؛ هیچ داده‌ای از خودش ندارد و فقط پنل همان سایت را باز می‌کند.
'use strict';

const { app, BrowserWindow, Menu, Notification, Tray, ipcMain, nativeImage, net, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const APP_ID = 'ir.parandfood.panel';
const APP_TITLE = 'پنل سفارش‌گیری';
const TRAY_TITLE = 'پنل پرند';
const HEALTH_TIMEOUT_MS = 10000;
const RETRY_MS = 15000;
const START_HIDDEN = process.argv.includes('--hidden');

// آیکون ۳۲ پیکسلی ساده؛ فقط وقتی assets/icon-192.png نبود به‌جای آیکون سینی استفاده می‌شود
const FALLBACK_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAA00lEQVR42u1XQQrCQAzcHaT4AcHv+TK/J/gB6cWeClpxO5kk3QrmVprMJOl2Mymls1VrwOlyfLbe36+PmpLAGrGaSI0mtiaCTHIGA5nkDBayydcwsQV5CxtbkX/jOKhAt2F8ez6Pg+8iYqtfEi+NTWT+PeGpWvX5OANM9RZgxnfmROlsiKpIjfmNDvwTUC4ZNmYfHWDUi6ULjK90EzLA1s9V1WnoGUavHZenoTr9mofQKqkjRCq8ut6rkBGxXHjkOaI2HHU3QOSapWDsfzXLXk672wRiBWhSs6LYiQAAAABJRU5ErkJggg==';

app.setAppUserModelId(APP_ID);

// بدون این سه سوییچ ویندوز و کرومیوم تایمرهای صفحه‌ی پنهان یا پوشیده را کند می‌کنند و هشدار سفارش دیر می‌رسد
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Tray | null} */
let tray = null;
let isQuitting = false;
let balloonShown = false;
let retryTimer = null;
let pendingCount = 0;
let config = { siteUrl: '', autoStart: true };

// ---------------------------------------------------------------- تنظیمات (در پوشه‌ی userData)

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    if (raw && typeof raw === 'object') {
      config = {
        siteUrl: typeof raw.siteUrl === 'string' ? raw.siteUrl : '',
        autoStart: raw.autoStart !== false,
      };
    }
  } catch {
    // اولین اجرا: فایل هنوز نیست
  }
}

function saveConfig() {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2), 'utf8');
}

/** فقط https (یا http روی localhost برای آزمایش)؛ خروجی فقط origin است: https://example.ir */
function normalizeSiteUrl(input) {
  let value = String(input || '').trim();
  if (!value) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = 'https://' + value;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
  if (!local && !url.hostname.includes('.')) return null;
  return url.origin;
}

function siteOrigin() {
  return normalizeSiteUrl(config.siteUrl);
}

function isInternalUrl(url) {
  if (url.startsWith('file:')) return true;
  const origin = siteOrigin();
  if (!origin) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** آیا درخواست IPC از یکی از صفحه‌های محلی برنامه (setup.html یا offline.html) آمده؟ */
function fromLocalPage(event) {
  const url = event.senderFrame ? event.senderFrame.url : '';
  return url.startsWith('file:');
}

/** آیا درخواست IPC از خود سایت پنل آمده؟ */
function fromSitePage(event) {
  const url = event.senderFrame ? event.senderFrame.url : '';
  const origin = siteOrigin();
  if (!origin || url.startsWith('file:')) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

async function checkSite(origin) {
  try {
    const res = await net.fetch(origin + '/api/health', { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, message: 'سایت جواب داد ولی آماده نیست (کد ' + res.status + '). آدرس را دوباره بررسی کنید.' };
    const data = await res.json().catch(() => null);
    if (!data || data.ok !== true) return { ok: false, message: 'این آدرس سایت پرند فود نیست یا سرویسش هنوز آماده نیست.' };
    return { ok: true };
  } catch {
    return { ok: false, message: 'به این آدرس وصل نشدم. اینترنت و آدرس را بررسی کنید.' };
  }
}

// ---------------------------------------------------------------- پنجره

function iconPath() {
  return path.join(__dirname, 'assets', 'icon-192.png');
}

function createWindow() {
  win = new BrowserWindow({
    width: 1100,
    height: 800,
    minWidth: 380,
    minHeight: 560,
    show: false,
    title: APP_TITLE,
    icon: iconPath(),
    autoHideMenuBar: true,
    backgroundColor: '#f6f9f1',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => {
    if (!START_HIDDEN || !siteOrigin()) win.show();
  });

  win.webContents.on('did-fail-load', (_event, code, description, validatedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3 || validatedUrl.startsWith('file:')) return; // -3: لغو شده توسط خود صفحه
    showOffline(description);
  });

  // بستن پنجره = رفتن به سینی سیستم؛ خروج واقعی فقط از منوی سینی
  win.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    win.hide();
    hintTray();
  });
  win.on('session-end', () => {
    isQuitting = true;
  });
  win.on('closed', () => {
    win = null;
  });
}

function openExternal(url) {
  if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
}

/** رفتار لینک‌ها برای هر صفحه‌ی برنامه (پنجره‌ی اصلی و پنجره‌های فرعی) */
function hardenContents(contents) {
  contents.on('will-attach-webview', (event) => event.preventDefault());
  // لینک تازه‌ی هم‌سایت (مثل «باز کردن عکس رسید در صفحه‌ی جدید») داخل خود برنامه و با همان نشست باز می‌شود؛
  // عکس رسید فقط برای ادمینِ واردشده باز می‌شود و مرورگر پیش‌فرض وارد نیست. هر چه بیرون از سایت است در مرورگر پیش‌فرض.
  contents.setWindowOpenHandler(({ url }) => {
    if (isInternalUrl(url) && !url.startsWith('file:')) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 900,
          height: 700,
          autoHideMenuBar: true,
          icon: iconPath(),
          webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
        },
      };
    }
    openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (isInternalUrl(url)) return;
    event.preventDefault();
    openExternal(url);
  });
}

function showWindow() {
  if (!win || win.isDestroyed()) {
    createWindow();
    loadSite();
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function hintTray() {
  if (balloonShown || !tray) return;
  balloonShown = true;
  try {
    tray.displayBalloon({
      title: TRAY_TITLE,
      content: 'برنامه در سینی سیستم ادامه می‌دهد تا هشدار سفارش‌ها را از دست ندهید. برای خروج کامل، روی آیکون راست‌کلیک کنید.',
    });
  } catch {
    // نمایش بالن در همه‌ی نسخه‌ها ممکن نیست؛ مهم نیست
  }
}

// ---------------------------------------------------------------- بارگذاری صفحه‌ها

function loadSite() {
  clearTimeout(retryTimer);
  retryTimer = null;
  if (!win || win.isDestroyed()) return;
  const origin = siteOrigin();
  if (!origin) {
    showSetup();
    return;
  }
  void win.loadURL(origin + '/admin/');
}

function showSetup() {
  if (!win || win.isDestroyed()) return;
  clearTimeout(retryTimer);
  retryTimer = null;
  void win.loadFile(path.join(__dirname, 'setup.html'));
  win.show();
}

function showOffline(reason) {
  if (!win || win.isDestroyed()) return;
  void win.loadFile(path.join(__dirname, 'offline.html'), {
    query: { reason: String(reason || ''), url: siteOrigin() || '' },
  });
  scheduleRetry();
}

/** هر ۱۵ ثانیه آرام و بی‌صدا امتحان می‌کند؛ تا سایت جواب ندهد صفحه‌ی آفلاین دست‌نخورده می‌ماند */
function scheduleRetry() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    const origin = siteOrigin();
    if (!origin) return;
    const result = await checkSite(origin);
    if (result.ok) loadSite();
    else scheduleRetry();
  }, RETRY_MS);
}

// ---------------------------------------------------------------- سینی سیستم و شروع خودکار

function applyAutoStart() {
  if (!app.isPackaged) return; // هنگام توسعه در رجیستری ویندوز ثبت نشود
  app.setLoginItemSettings({ openAtLogin: Boolean(config.autoStart), args: ['--hidden'] });
}

function createTray() {
  let image = nativeImage.createFromPath(iconPath());
  if (image.isEmpty()) image = nativeImage.createFromDataURL(FALLBACK_ICON);
  tray = new Tray(image.resize({ width: 32, height: 32, quality: 'best' }));
  tray.on('click', showWindow);
  buildTrayMenu();
  updateTrayTooltip();
}

function buildTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'باز کردن پنل', click: showWindow },
      { type: 'separator' },
      {
        label: 'شروع خودکار با ویندوز',
        type: 'checkbox',
        checked: Boolean(config.autoStart),
        click: (item) => {
          config.autoStart = item.checked;
          saveConfig();
          applyAutoStart();
        },
      },
      {
        label: 'تغییر آدرس سایت',
        click: () => {
          if (!win || win.isDestroyed()) createWindow();
          showSetup();
        },
      },
      { type: 'separator' },
      {
        label: 'خروج',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function updateTrayTooltip() {
  if (!tray) return;
  tray.setToolTip(pendingCount > 0 ? TRAY_TITLE + ' — ' + pendingCount + ' سفارش جدید' : TRAY_TITLE);
}

// ---------------------------------------------------------------- سفارش تازه (پیام از preload)

function clampCount(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.min(Math.max(n, 0), 999) : 0;
}

function handleNewOrder(info) {
  const count = clampCount(info && info.count);
  const silent = Boolean(info && info.silent); // صدای خود پنل پخش می‌شود؛ اعلان ویندوز بی‌صدا باشد
  const body = count > 1 ? count + ' سفارش جدید منتظر شماست.' : 'یک سفارش جدید منتظر شماست.';
  const note = new Notification({ title: 'سفارش جدید رسید', body, silent, icon: iconPath() });
  note.on('click', showWindow);
  note.show();
  if (win && !win.isDestroyed() && win.isVisible() && !win.isFocused()) win.flashFrame(true);
}

function handlePending(info) {
  pendingCount = clampCount(info && info.count);
  const badge = info && typeof info.badge === 'string' ? info.badge : '';
  if (win && !win.isDestroyed()) {
    if (pendingCount > 0 && badge.startsWith('data:image/png;base64,') && badge.length < 30000) {
      win.setOverlayIcon(nativeImage.createFromDataURL(badge), pendingCount + ' سفارش جدید');
    } else {
      win.setOverlayIcon(null, '');
    }
  }
  updateTrayTooltip();
}

ipcMain.on('pd:new-order', (event, info) => {
  if (fromSitePage(event)) handleNewOrder(info);
});
ipcMain.on('pd:pending', (event, info) => {
  if (fromSitePage(event)) handlePending(info);
});
ipcMain.on('pd:retry', (event) => {
  if (fromLocalPage(event)) loadSite();
});
ipcMain.handle('pd:get-config', (event) => {
  if (!fromLocalPage(event)) return null;
  return { siteUrl: config.siteUrl, autoStart: Boolean(config.autoStart) };
});
ipcMain.handle('pd:save-config', async (event, payload) => {
  if (!fromLocalPage(event)) return { ok: false, message: 'درخواست مجاز نیست.' };
  const origin = normalizeSiteUrl(payload && payload.siteUrl);
  if (!origin) return { ok: false, message: 'آدرس سایت درست نیست. مثال: https://example.ir' };
  const result = await checkSite(origin);
  if (!result.ok) return result;
  config.siteUrl = origin;
  config.autoStart = Boolean(payload && payload.autoStart);
  saveConfig();
  applyAutoStart();
  buildTrayMenu();
  setTimeout(loadSite, 150);
  return { ok: true };
});

// ---------------------------------------------------------------- شروع برنامه

function start() {
  loadConfig();

  // فقط همین‌ها: تازه‌سازی، بزرگ‌نمایی و ویرایش متن (Alt نوار منو را نشان می‌دهد)
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'پنل',
        submenu: [
          { role: 'reload', label: 'تازه‌سازی' },
          { role: 'forceReload', label: 'تازه‌سازی کامل' },
          { type: 'separator' },
          { role: 'resetZoom', label: 'اندازه‌ی اصلی' },
          { role: 'zoomIn', label: 'بزرگ‌تر' },
          { role: 'zoomOut', label: 'کوچک‌تر' },
          { type: 'separator' },
          { role: 'togglefullscreen', label: 'تمام‌صفحه' },
        ],
      },
      {
        label: 'ویرایش',
        submenu: [
          { role: 'undo', label: 'بازگردانی' },
          { role: 'redo', label: 'ازنو' },
          { type: 'separator' },
          { role: 'cut', label: 'برش' },
          { role: 'copy', label: 'کپی' },
          { role: 'paste', label: 'چسباندن' },
          { role: 'selectAll', label: 'انتخاب همه' },
        ],
      },
    ]),
  );

  // فقط مجوزهای لازم پنل: اعلان، تمام‌صفحه و کپی در کلیپ‌بورد
  const allowed = ['notifications', 'fullscreen', 'clipboard-sanitized-write'];
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => {
    callback(allowed.includes(permission));
  });

  createTray();
  createWindow();
  applyAutoStart();

  if (siteOrigin()) loadSite();
  else showSetup();
}

app.on('before-quit', () => {
  isQuitting = true;
});
app.on('web-contents-created', (_event, contents) => {
  hardenContents(contents);
});
app.on('window-all-closed', () => {
  // برنامه در سینی می‌ماند؛ خروج فقط از منوی سینی
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (app.isReady()) showWindow();
  });
  void app.whenReady().then(start);
}
