const { app, BrowserWindow, Tray, Menu, shell, nativeImage, ipcMain, powerMonitor } = require('electron');
const { autoUpdater } = require('electron-updater');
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
    titleBarStyle: 'hidden',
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
          if (app.isPackaged) {
            app.setLoginItemSettings({
              openAtLogin: Boolean(openAtLogin),
              path: process.execPath,
            });
          }
        } catch {}
      };
    }
    activePort = (await globalThis.__xanyReady) || 3550;
    setupAutoUpdater();
    createTray();
    createWindow(activePort);
  });
}

function setupAutoUpdater() {
  const state = {
    supported: app.isPackaged,
    currentVersion: app.getVersion(),
    status: app.isPackaged ? 'idle' : 'dev',
    version: null,
    percent: 0,
    error: null,
  };

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    state.status = 'checking';
    state.error = null;
  });
  autoUpdater.on('update-available', (info) => {
    state.status = 'available';
    state.version = info?.version || null;
    state.error = null;
  });
  autoUpdater.on('update-not-available', () => {
    state.status = 'up-to-date';
    state.version = null;
    state.error = null;
  });
  autoUpdater.on('download-progress', (prog) => {
    state.status = 'downloading';
    state.percent = Math.round(Number(prog?.percent) || 0);
  });
  autoUpdater.on('update-downloaded', (info) => {
    state.status = 'downloaded';
    state.version = info?.version || state.version;
    state.percent = 100;
    state.error = null;
  });
  autoUpdater.on('error', (err) => {
    state.status = 'error';
    state.error = err?.message || 'Error al buscar actualizaciones';
  });

  globalThis.__xanyUpdater = {
    getState: () => ({ ...state }),
    check: async () => {
      if (!app.isPackaged) return { ...state, status: 'dev' };
      try {
        await autoUpdater.checkForUpdates();
      } catch (err) {
        state.status = 'error';
        state.error = err?.message || 'Error al buscar actualizaciones';
      }
      return { ...state };
    },
    download: async () => {
      if (!app.isPackaged) return { ...state, status: 'dev' };
      try {
        state.status = 'downloading';
        state.percent = 0;
        await autoUpdater.downloadUpdate();
      } catch (err) {
        state.status = 'error';
        state.error = err?.message || 'Error al descargar actualización';
      }
      return { ...state };
    },
    install: () => {
      if (!app.isPackaged) return false;
      isQuitting = true;
      autoUpdater.quitAndInstall(false, true);
      return true;
    },
  };

  if (app.isPackaged) {
    setTimeout(() => {
      autoUpdater.checkForUpdates().catch(() => {});
    }, 4000);
  }
}

app.on('before-quit', () => {
  isQuitting = true;
});
