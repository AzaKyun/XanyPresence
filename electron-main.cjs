const { app, BrowserWindow, Tray, Menu, shell, nativeImage, ipcMain, powerMonitor } = require('electron');
const { autoUpdater } = require('electron-updater');
const { execFile } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const startedAtLogin = process.argv.includes('--autostart');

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
  } else if (action === 'close') {
    const closeBehavior = globalThis.__xanyControls?.getCloseBehavior?.() || 'minimize';
    if (closeBehavior === 'quit') {
      isQuitting = true;
      app.quit();
    } else {
      mainWindow.hide();
    }
  }
});

function createWindow(port = activePort, showWindow = true) {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 920,
    minHeight: 640,
    show: showWindow,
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
    const closeBehavior = globalThis.__xanyControls?.getCloseBehavior?.() || 'minimize';
    if (!isQuitting && closeBehavior !== 'quit') {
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

function applyOpenAtLogin(openAtLogin) {
  const enabled = Boolean(openAtLogin);
  const args = app.isPackaged ? ['--autostart'] : [path.resolve(__dirname), '--autostart'];
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      path: process.execPath,
      args,
    });
  } catch {}

  if (process.platform === 'win32') {
    const runKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    const cmdVal = `"${process.execPath}" ${args.map((a) => `"${a}"`).join(' ')}`;
    if (enabled) {
      execFile('reg.exe', ['add', runKey, '/v', 'XanyPresence', '/t', 'REG_SZ', '/d', cmdVal, '/f'], { windowsHide: true }, () => {});
    } else {
      execFile('reg.exe', ['delete', runKey, '/v', 'XanyPresence', '/f'], { windowsHide: true }, () => {});
    }
  }
}

if (gotLock) {
  app.whenReady().then(async () => {
    await import(pathToFileURL(path.join(__dirname, 'index.js')).href);
    if (globalThis.__xanyControls) {
      globalThis.__xanyControls.setOpenAtLogin = applyOpenAtLogin;
      globalThis.__xanyControls.setAlwaysOnTop = (val) => {
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.setAlwaysOnTop(Boolean(val));
          }
        } catch {}
      };
      globalThis.__xanyControls.openDataDir = () => {
        try {
          const targetDir = process.env.XANY_DATA_DIR || __dirname;
          void shell.openPath(targetDir);
          return true;
        } catch {
          return false;
        }
      };
      if (typeof globalThis.__xanyControls.getOpenAtLogin === 'function') {
        applyOpenAtLogin(globalThis.__xanyControls.getOpenAtLogin());
      }
    }
    activePort = (await globalThis.__xanyReady) || 3550;
    setupAutoUpdater();
    createTray();
    createWindow(activePort, !startedAtLogin);
    if (globalThis.__xanyControls?.getAlwaysOnTop?.()) {
      globalThis.__xanyControls.setAlwaysOnTop(true);
    }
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
      setTimeout(() => {
        cleanupForQuit();
        app.releaseSingleInstanceLock();
        autoUpdater.quitAndInstall(false, true);
        setTimeout(() => {
          app.exit(0);
        }, 500);
      }, 100);
      return true;
    },
  };

  if (app.isPackaged) {
    setTimeout(() => {
      autoUpdater.checkForUpdates().catch(() => {});
    }, 4000);
  }
}

function cleanupForQuit() {
  isQuitting = true;
  if (tray) {
    tray.destroy();
    tray = null;
  }
  globalThis.__xanyControls?.shutdown?.();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.destroy();
    mainWindow = null;
  }
}

app.on('window-all-closed', () => {
  if (isQuitting) {
    app.quit();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  if (tray) {
    tray.destroy();
    tray = null;
  }
  globalThis.__xanyControls?.shutdown?.();
});
