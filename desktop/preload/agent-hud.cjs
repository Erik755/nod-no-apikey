const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Set();
const messageListeners = new Set();
const streamListeners = new Set();
const approvalListeners = new Set();
const statusListeners = new Set();
const permissionsListeners = new Set();
ipcRenderer.on('nod:hud:state', (_event, state) => {
  for (const listener of listeners) listener(state);
});
ipcRenderer.on('nod:hud:messages', (_event, payload) => {
  for (const listener of messageListeners) listener(payload);
});
ipcRenderer.on('nod:hud:stream', (_event, payload) => {
  for (const listener of streamListeners) listener(payload);
});
ipcRenderer.on('nod:hud:approvals', (_event, payload) => {
  for (const listener of approvalListeners) listener(payload);
});
ipcRenderer.on('nod:hud:status', (_event, payload) => {
  for (const listener of statusListeners) listener(payload);
});
ipcRenderer.on('nod:hud:permissions', (_event, payload) => {
  for (const listener of permissionsListeners) listener(payload);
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
  getStatus: () => ipcRenderer.invoke('nod:hud:get-status'),
  getPermissions: () => ipcRenderer.invoke('nod:hud:get-permissions'),
  openPermission: (which) => ipcRenderer.invoke('nod:hud:open-permission', which),
  getApprovals: () => ipcRenderer.invoke('nod:hud:get-approvals'),
  respondApproval: (payload) => ipcRenderer.invoke('nod:hud:respond-approval', payload),
  sendMessage: (payload) => ipcRenderer.invoke('nod:hud:send-message', payload),
  uploadFile: (payload) => ipcRenderer.invoke('nod:hud:upload-file', payload),
  sendAudio: (payload) => ipcRenderer.invoke('nod:hud:send-audio', payload),
  getAttachmentDataUrl: (id) => ipcRenderer.invoke('nod:hud:attachment-data', id),
  setTyping: (typing) => ipcRenderer.invoke('nod:hud:typing', Boolean(typing)),
  onState: (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  onMessages: (listener) => {
    messageListeners.add(listener);
    return () => messageListeners.delete(listener);
  },
  onStream: (listener) => {
    streamListeners.add(listener);
    return () => streamListeners.delete(listener);
  },
  onApprovals: (listener) => {
    approvalListeners.add(listener);
    return () => approvalListeners.delete(listener);
  },
  onStatus: (listener) => {
    statusListeners.add(listener);
    return () => statusListeners.delete(listener);
  },
  onPermissions: (listener) => {
    permissionsListeners.add(listener);
    return () => permissionsListeners.delete(listener);
  },
});
