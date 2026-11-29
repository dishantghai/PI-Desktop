const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("pluginBridge", {
  async invoke(channel, payload = {}) {
    try {
      return await ipcRenderer.invoke("bridge", { channel, payload });
    } catch (err) {
      // Electron prefixes remote errors; keep the plugin's own message like the host does.
      throw new Error(String(err?.message ?? err).replace(/^Error invoking remote method 'bridge': (Error: )?/, ""));
    }
  },
  on() {},
});
