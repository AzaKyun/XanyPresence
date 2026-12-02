const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('xanyWindow', {
  minimize: () => ipcRenderer.send('xany-win', 'minimize'),
  maximize: () => ipcRenderer.send('xany-win', 'maximize'),
  close: () => ipcRenderer.send('xany-win', 'close'),
});
