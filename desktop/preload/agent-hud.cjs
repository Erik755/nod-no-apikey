const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Set();
ipcRenderer.on('nod:hud:state', (_event, state) => {
  for (const listener of listeners) listener(state);
});

contextBridge.exposeInMainWorld('nodHud', {
  getState: () => ipcRenderer.invoke('nod:hud:get-state'),
  disconnect: () => ipcRenderer.invoke('nod:hud:disconnect'),
  connect: (profileId) => ipcRenderer.invoke('nod:hud:connect', profileId),
  addAndConnect: (profile) => ipcRenderer.invoke('nod:hud:add-connect', profile),
  removeProfile: (profileId) => ipcRenderer.invoke('nod:hud:remove-profile', profileId),
  setExpanded: (expanded) => ipcRenderer.invoke('nod:hud:set-expanded', Boolean(expanded)),
  onState: (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
});
