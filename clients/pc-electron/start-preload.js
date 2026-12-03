const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('start', {
  get: () => ipcRenderer.invoke('start:get'),
  connect: hub => ipcRenderer.invoke('start:connect', hub),
  back: () => ipcRenderer.send('app:show-start'),
})
