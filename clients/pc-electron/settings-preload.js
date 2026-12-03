const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('settings', {
  get: () => ipcRenderer.invoke('settings:get'),
  save: hub => ipcRenderer.invoke('settings:save', hub),
  cancel: () => ipcRenderer.send('settings:cancel'),
})
