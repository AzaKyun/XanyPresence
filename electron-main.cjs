const { app, BrowserWindow, Tray, Menu, shell, nativeImage } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let mainWindow = null;
let tray = null;
let isQuitting = false;
let activePort = 3550;

process.env.XANY_ELECTRON = '1';
process.env.XANY_DATA_DIR = app.getPath('userData');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function getIcon() {
  const iconPath = path.join(__dirname, 'public', 'icon.png');
  return nativeImage.createFromPath(iconPath);
}

function createWindow(port = activePort) {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 900,
    minHeight: 620,
    title: 'XanyPresence',
    icon: getIcon(),
    backgroundColor: '#0c0d10',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  mainWindow.loadURL(`http://localhost:${port}`);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

function buildTrayMenu() {
  const enabled = globalThis.__xanyControls?.isEnabled ? globalThis.__xanyControls.isEnabled() : true;
  return Menu.buildFromTemplate([
    {
      label: 'Abrir XanyPresence',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        } else {
          createWindow(activePort);
        }
      },
    },
    {
      label: enabled ? 'Pausar Rich Presence' : 'Reanudar Rich Presence',
      click: () => {
        globalThis.__xanyControls?.toggleEnabled?.();
        if (tray) tray.setContextMenu(buildTrayMenu());
      },
    },
    { type: 'separator' },
    {
      label: 'Salir',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
}

function createTray() {
  const icon = getIcon().resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('XanyPresence — Discord Rich Presence');
  tray.setContextMenu(buildTrayMenu());
  tray.on('click', () => {
    if (tray) tray.setContextMenu(buildTrayMenu());
  });
  tray.on('double-click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

if (gotLock) {
  app.whenReady().then(async () => {
    await import(pathToFileURL(path.join(__dirname, 'index.js')).href);
    activePort = (await globalThis.__xanyReady) || 3550;
    createTray();
    createWindow(activePort);
  });
}

app.on('before-quit', () => {
  isQuitting = true;
});
