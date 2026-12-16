const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('meetingRoomWindows', {
  postMessage: ({action}) => ipcRenderer.invoke('meeting-storage', action)
})
