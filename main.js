'use strict';

// Desktop app wrapper: runs the giveaway server inside the app and shows the control panel in a window.

const { app, BrowserWindow, Menu, shell, clipboard, dialog } = require('electron');

process.env.HOST = '127.0.0.1';
process.env.PORT = process.env.PORT || '3000';
const PORT = process.env.PORT;
const ORIGIN = 'http://127.0.0.1:' + PORT;
const OVERLAY_URL = 'http://localhost:' + PORT + '/overlay.html';

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let win = null;
  const server = require('./server.js');

  server.on('error', (err) => {
    const msg = err && err.code === 'EADDRINUSE'
      ? 'Port ' + PORT + ' is already in use. Close any other copy of the giveaway (or anything else using that port) and open the app again.'
      : 'Could not start the giveaway server: ' + ((err && err.message) || err);
    dialog.showErrorBox('TikTok Giveaway', msg);
    app.quit();
  });

  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  function createWindow() {
    win = new BrowserWindow({
      width: 1180,
      height: 900,
      minWidth: 420,
      minHeight: 600,
      backgroundColor: '#0e0a1a',
      title: 'TikTok Giveaway',
      autoHideMenuBar: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    win.loadURL(ORIGIN + '/panel.html');
    win.on('closed', () => { win = null; });
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (e, url) => {
      if (!url.startsWith(ORIGIN)) e.preventDefault();
    });
  }

  function buildMenu() {
    const template = [
      {
        label: 'Giveaway',
        submenu: [
          {
            label: 'Copy overlay address',
            accelerator: 'CmdOrCtrl+Shift+C',
            click: () => clipboard.writeText(OVERLAY_URL)
          },
          {
            label: 'Preview overlay in browser',
            click: () => shell.openExternal(OVERLAY_URL)
          },
          { type: 'separator' },
          { role: 'quit' }
        ]
      },
      { label: 'View', submenu: [{ role: 'reload' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { role: 'togglefullscreen' }] }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  app.whenReady().then(() => {
    buildMenu();
    if (server.listening) createWindow();
    else server.once('listening', createWindow);
  });

  app.on('window-all-closed', () => app.quit());
}
