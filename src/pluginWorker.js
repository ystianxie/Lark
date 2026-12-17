let runtime;
let manifest;
let nextCallId = 0;
const hostCalls = new Map();

function callHost(path, args = []) {
  return new Promise((resolve, reject) => {
    const callId = ++nextCallId;
    hostCalls.set(callId, {resolve, reject});
    try {
      self.postMessage({type: "rpc", callId, path, args});
    } catch (error) {
      hostCalls.delete(callId);
      reject(error);
    }
  });
}

function createContext(state = {}) {
  const api = {};
  const permissionMethods = {
    "url.open": "openUrl",
    "file.open": "openFile",
    "clipboard.read": "readClipboard",
    "clipboard.write": "writeClipboard",
  };
  for (const permission of manifest.permissions || []) {
    const method = permissionMethods[permission];
    if (method) api[method] = (...args) => callHost(`api.${method}`, args);
  }
  if ((manifest.permissions || []).includes("python.execute")) {
    api.runPython = (...args) => callHost("api.runPython", args);
  }
  api.getConfig = (...args) => callHost("api.getConfig", args);
  api.setConfig = (...args) => callHost("api.setConfig", args);

  const ui = {close: (...args) => callHost("ui.close", args)};
  if ((manifest.permissions || []).includes("notification.send")) {
    ui.notify = Object.fromEntries(["success", "info", "warning", "error"]
      .map(level => [level, (...args) => callHost(`ui.notify.${level}`, args)]));
    ui.actions = {
      open: (path, label) => ({type: "open", path, ...(label === undefined ? {} : {label})}),
      openDir: (path, label) => ({type: "open_dir", path, ...(label === undefined ? {} : {label})}),
      close: label => ({type: "close", ...(label === undefined ? {} : {label})}),
    };
  }
  return {
    theme: state.theme || {},
    input: {text: state.text || "", file: state.file || null, selection: state.selection || null},
    ui,
    api,
  };
}

function errorMessage(error) {
  return error instanceof Error ? error.stack || error.message : String(error);
}

self.onmessage = async ({data}) => {
  if (data.type === "rpc-result") {
    const pending = hostCalls.get(data.callId);
    if (!pending) return;
    hostCalls.delete(data.callId);
    if (data.error) pending.reject(new Error(data.error));
    else pending.resolve(data.value);
    return;
  }

  try {
    if (data.type === "init") {
      manifest = data.manifest;
      const url = URL.createObjectURL(new Blob([data.source], {type: "text/javascript"}));
      let module;
      try {
        module = await import(/* @vite-ignore */ url);
      } finally {
        URL.revokeObjectURL(url);
      }
      if (typeof module.activate !== "function") throw new Error(`插件 ${manifest.id} 未导出 activate()`);
      runtime = await module.activate(createContext(data.state));
      if (typeof runtime?.execute !== "function") throw new Error(`插件 ${manifest.id} 未提供 execute()`);
      self.postMessage({type: "ready"});
      return;
    }
    if (data.type === "execute") {
      const value = await runtime.execute(data.handler, data.payload);
      self.postMessage({type: "result", requestId: data.requestId, value});
    }
  } catch (error) {
    self.postMessage({type: "error", requestId: data.requestId, error: errorMessage(error)});
  }
};
