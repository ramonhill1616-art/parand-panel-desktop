// مسیر: desktop/preload.js
// پل امن بین صفحه و برنامه (contextIsolation روشن، بدون دسترسی Node در صفحه).
//   window.parandDesktop: برای پنل ادمین سایت (src/lib/desktop-bridge.ts) — اعلان سفارش تازه و عدد روی آیکون
//   window.parandSetup:   فقط برای صفحه‌های محلی برنامه (setup.html و offline.html)
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/** دایره‌ی نارنجی با عدد (برای آیکون روی نوار وظیفه)؛ در خود صفحه کشیده می‌شود، چون بخش اصلی Electron بوم ندارد */
function badgeDataUrl(count) {
  const size = 32;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext('2d');
  if (!g) return '';
  g.fillStyle = '#fd6702';
  g.beginPath();
  g.arc(16, 16, 15, 0, Math.PI * 2);
  g.fill();
  const text = count > 9 ? '9+' : String(count);
  g.fillStyle = '#1d2a17';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = 'bold ' + (text.length > 1 ? 17 : 21) + 'px "Segoe UI", Arial, sans-serif';
  g.fillText(text, 16, 17);
  return canvas.toDataURL('image/png');
}

contextBridge.exposeInMainWorld('parandDesktop', {
  notifyNewOrder(info) {
    ipcRenderer.send('pd:new-order', {
      count: Number(info && info.count) || 0,
      silent: Boolean(info && info.silent),
    });
  },
  setPending(count) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    ipcRenderer.send('pd:pending', { count: n, badge: n > 0 ? badgeDataUrl(n) : '' });
  },
});

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('parandSetup', {
    getConfig: () => ipcRenderer.invoke('pd:get-config'),
    saveConfig: (payload) => ipcRenderer.invoke('pd:save-config', payload),
    retry: () => ipcRenderer.send('pd:retry'),
  });
}
