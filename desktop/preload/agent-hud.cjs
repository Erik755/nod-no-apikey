const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Set();
const messageListeners = new Set();
ipcRenderer.on('nod:hud:state', (_event, state) => {
  for (const listener of listeners) listener(state);
});
ipcRenderer.on('nod:hud:messages', (_event, payload) => {
  for (const listener of messageListeners) listener(payload);
});

contextBridge.exposeInMainWorld('nodHud', {
  getState: () => ipcRenderer.invoke('nod:hud:get-state'),
  disconnect: () => ipcRenderer.invoke('nod:hud:disconnect'),
  connect: (profileId) => ipcRenderer.invoke('nod:hud:connect', profileId),
  addAndConnect: (profile) => ipcRenderer.invoke('nod:hud:add-connect', profile),
  removeProfile: (profileId) => ipcRenderer.invoke('nod:hud:remove-profile', profileId),
  setExpanded: (expanded) => ipcRenderer.invoke('nod:hud:set-expanded', Boolean(expanded)),
  setMode: (mode) => ipcRenderer.invoke('nod:hud:set-mode', mode),
  hide: () => ipcRenderer.invoke('nod:hud:hide'),
  tunnelHealth: () => ipcRenderer.invoke('nod:hud:tunnel-health'),
  reconnectTunnel: () => ipcRenderer.invoke('nod:hud:reconnect-tunnel'),
  getMessages: () => ipcRenderer.invoke('nod:hud:get-messages'),
  sendMessage: (text) => ipcRenderer.invoke('nod:hud:send-message', text),
  setTyping: (typing) => ipcRenderer.invoke('nod:hud:typing', Boolean(typing)),
  onState: (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  onMessages: (listener) => {
    messageListeners.add(listener);
    return () => messageListeners.delete(listener);
  },
});
