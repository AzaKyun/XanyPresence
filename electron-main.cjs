const { app, BrowserWindow, Tray, Menu, shell, nativeImage, ipcMain, powerMonitor } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let mainWindow = null;
let tray = null;
let isQuitting = false;
let activePort = 3550;

process.env.XANY_ELECTRON = '1';
process.env.XANY_DATA_DIR = app.getPath('userData');
globalThis.__xanyIdleSec = () => {
  try {
    return powerMonitor.getSystemIdleTime();
  } catch {
    return 0;
  }
};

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
  const iconPath = path.join(__dirname, 'public', 'icon.ico');
  return nativeImage.createFromPath(iconPath);
}

ipcMain.on('xany-win', (_event, action) => {
  if (!mainWindow) return;
  if (action === 'minimize') mainWindow.minimize();
  else if (action === 'maximize') {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  } else if (action === 'close') mainWindow.hide();
});

function createWindow(port = activePort) {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 920,
    minHeight: 640,
    frame: false,
    title: 'XanyPresence',
    icon: getIcon(),
    backgroundColor: '#0c0d10',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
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
  const presets = globalThis.__xanyControls?.getPresets ? globalThis.__xanyControls.getPresets() : [];

  const template = [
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
  ];

  if (presets.length > 0) {
    template.push({
      label: 'Perfiles rápidos',
      submenu: presets.map((p) => ({
        label: p.name,
        click: () => globalThis.__xanyControls?.applyPreset?.(p.id),
      })),
    });
  }

  template.push(
    { type: 'separator' },
    {
      label: 'Salir',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    }
  );

  return Menu.buildFromTemplate(template);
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
    if (globalThis.__xanyControls) {
      globalThis.__xanyControls.setOpenAtLogin = (openAtLogin) => {
        try {
          app.setLoginItemSettings({ openAtLogin: Boolean(openAtLogin) });
        } catch {}
      };
    }
    activePort = (await globalThis.__xanyReady) || 3550;
    createTray();
    createWindow(activePort);
  });
}

app.on('before-quit', () => {
  isQuitting = true;
});
