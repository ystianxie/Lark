import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { actions, createNotification, createPluginNotifier } from "./utils/notify";
import { mountPluginControl } from "./pluginControls";

const runtimes = new Map();
const actionWorkers = new Map();
const actionWorkerStarts = new Map();
const actionWorkerGenerations = new Map();
const PLUGIN_EXECUTION_TIMEOUT_MS = 35_000;
const RPC_PATHS = new Set([
  "api.openUrl", "api.openFile", "api.readClipboard", "api.writeClipboard", "api.runPython",
  "api.getConfig", "api.setConfig", "ui.close", "ui.notify.success", "ui.notify.info",
  "ui.notify.warning", "ui.notify.error",
]);

function rejectWorkerRequests(entry, error) {
  entry.readyReject?.(error);
  entry.readyReject = null;
  for (const pending of entry.requests.values()) pending.reject(error);
  entry.requests.clear();
}

function stopActionWorker(pluginId, error = new Error(`插件 ${pluginId} 已停止`)) {
  const entry = actionWorkers.get(pluginId);
  if (!entry) return;
  actionWorkers.delete(pluginId);
  entry.worker.terminate();
  rejectWorkerRequests(entry, error);
}

function contextMethod(context, path) {
  if (!RPC_PATHS.has(path)) throw new Error(`插件请求了不允许的宿主能力：${path}`);
  return path.split(".").reduce((value, key) => value?.[key], context);
}

async function createActionWorker(manifest, state, generation) {
  if (manifest.entry?.type !== "js" || !manifest.entry.path) {
    throw new Error(`插件 ${manifest.id} 没有 JS entry`);
  }
  const root = manifest.__root || "";
  const path = manifest.entry.path.startsWith("./")
    ? `${root}/${manifest.entry.path.slice(2)}`
    : (manifest.entry.path.includes(":") ? manifest.entry.path : `${root}/${manifest.entry.path}`);
  const source = await fetch(convertFileSrc(path)).then(response => {
    if (!response.ok) throw new Error(`插件入口加载失败: ${response.status}`);
    return response.text();
  });
  if ((actionWorkerGenerations.get(manifest.id) || 0) !== generation) {
    throw new Error(`插件 ${manifest.id} 已刷新，已取消旧运行时`);
  }
  const worker = new Worker(new URL("./pluginWorker.js", import.meta.url), {type: "module"});
  const entry = {worker, context: createPluginContext(manifest, state), requests: new Map(), nextRequestId: 0};
  entry.ready = new Promise((resolve, reject) => {
    entry.readyResolve = resolve;
    entry.readyReject = reject;
  });
  worker.onmessage = async ({data}) => {
    if (data.type === "ready") {
      entry.readyResolve();
      entry.readyReject = null;
      return;
    }
    if (data.type === "rpc") {
      try {
        const method = contextMethod(entry.context, data.path);
        if (typeof method !== "function") throw new Error(`插件未声明宿主能力：${data.path}`);
        const value = await method(...data.args);
        worker.postMessage({type: "rpc-result", callId: data.callId, value});
      } catch (error) {
        worker.postMessage({type: "rpc-result", callId: data.callId, error: String(error)});
      }
      return;
    }
    if (data.type === "error" && data.requestId === undefined) {
      stopActionWorker(manifest.id, new Error(data.error));
      return;
    }
    const pending = entry.requests.get(data.requestId);
    if (!pending) return;
    entry.requests.delete(data.requestId);
    if (data.type === "error") pending.reject(new Error(data.error));
    else pending.resolve(data.value);
  };
  worker.onerror = event => {
    stopActionWorker(manifest.id, new Error(event.message || `插件 ${manifest.id} Worker 异常`));
  };
  actionWorkers.set(manifest.id, entry);
  worker.postMessage({type: "init", source, manifest: {
    id: manifest.id, permissions: Array.isArray(manifest.permissions) ? manifest.permissions : [],
  }, state: {
    text: state.text || "", file: state.file || null, selection: state.selection || null, theme: state.theme || {},
  }});
  await entry.ready;
  return entry;
}

async function actionWorker(manifest, state) {
  const existing = actionWorkers.get(manifest.id);
  if (existing) {
    existing.context = createPluginContext(manifest, state);
    await existing.ready;
    return existing;
  }
  const starting = actionWorkerStarts.get(manifest.id);
  if (starting) return starting;
  const generation = actionWorkerGenerations.get(manifest.id) || 0;
  const start = createActionWorker(manifest, state, generation);
  actionWorkerStarts.set(manifest.id, start);
  try {
    return await start;
  } finally {
    if (actionWorkerStarts.get(manifest.id) === start) actionWorkerStarts.delete(manifest.id);
  }
}

async function executeInActionWorker(manifest, workflow, state, payload) {
  const entry = await actionWorker(manifest, state);
  entry.context = createPluginContext(manifest, state);
  const requestId = ++entry.nextRequestId;
  return new Promise((resolve, reject) => {
    entry.requests.set(requestId, {resolve, reject});
    entry.worker.postMessage({
      type: "execute", requestId, handler: workflow.handler || workflow.action || workflow.id,
      payload: {text: payload.text || "", file: payload.file || null,
        allowResultNotification: payload.allowResultNotification === true},
    });
  });
}

// 向导更新插件文件后，仅卸载该插件的旧运行时；下次执行时会从磁盘重新加载。
export async function invalidatePluginRuntime(pluginId) {
  const runtime = runtimes.get(pluginId);
  actionWorkerGenerations.set(pluginId, (actionWorkerGenerations.get(pluginId) || 0) + 1);
  actionWorkerStarts.delete(pluginId);
  stopActionWorker(pluginId);
  try {
    await runtime?.unmount?.();
  } catch (error) {
    console.warn(`插件 ${pluginId} 卸载失败`, error);
  } finally {
    runtimes.delete(pluginId);
  }
}

export async function invalidateAllPluginRuntimes() {
  for (const pluginId of new Set([...runtimes.keys(), ...actionWorkers.keys(), ...actionWorkerStarts.keys()])) {
    await invalidatePluginRuntime(pluginId);
  }
}

const permissions = {
  "url.open": (url) => invoke("open_url", { url }),
  "file.open": (path) => invoke("open_file", { filePath: path }),
  "clipboard.read": () => invoke("clipboard_control", { text: "", control: "read", paste: false }),
  "clipboard.write": (text) => invoke("clipboard_control", { text, control: "write", paste: false, dataType: "text" }),
};
const apiNames = {
  "url.open": "openUrl",
  "file.open": "openFile",
  "clipboard.read": "readClipboard",
  "clipboard.write": "writeClipboard",
};

export function normalizePluginPath(path) {
  return String(path || "")
    .replace(/^\\\\\?\\/, "")
    .replaceAll("\\", "/")
    .replace(/\/+$/, "");
}

export function createPluginContext(manifest, state = {}) {
  const pluginNotify = createPluginNotifier(manifest);
  const api = {};
  for (const permission of manifest.permissions || []) {
    if (permissions[permission]) api[apiNames[permission] || permission.replace('.', '_')] = permissions[permission];
  }
  if ((manifest.permissions || []).includes("python.execute")) {
    // 解释器由宿主的「应用设置 → Python 环境」决定，不再从 manifest 读取：
    // manifest.runtime.pythonPath 从来没有写入端，是个只读不写的死字段（已移除）。
    // 同样不传 timeoutMs，由宿主用默认的 30 秒。
    api.runPython = async (task, args = {}) => {
      const response = await invoke("run_python_plugin", {
        scriptPath: `${normalizePluginPath(manifest.__root)}/python/main.py`,
        request: { id: `${manifest.id}-${Date.now()}`, task, args },
      });
      const stderr = response?.__larkPythonStderr;
      if (stderr) console.log(`[插件 ${manifest.id} / Python ${task}]\n${stderr}`);
      if (response && typeof response === "object") delete response.__larkPythonStderr;
      return response;
    };
  }
  // 配置是插件自己的数据，不额外引入权限项：宿主只按 manifest 的 config 声明过滤键。
  // 必须每次调用都向宿主取值，不能在此快照——runtime 会按插件 id 缓存且 activate 只执行一次，
  // 快照会导致用户在组件库改完配置后不生效。
  api.getConfig = () => invoke("get_plugin_settings", { pluginId: manifest.id });
  api.setConfig = (values) => invoke("save_plugin_settings", { pluginId: manifest.id, values });
  return {
    theme: state.theme || {},
    input: { text: state.text || "", file: state.file || null, selection: state.selection || null },
    ui: {
      ...(state.ui || {}),
      mountControl: mountPluginControl,
      // Load the editor and its workers only when a plugin requests it.
      mountDiffEditor: async (container, options = {}) => {
        options.signal?.throwIfAborted();
        const {mountPluginDiffEditor} = await import("./pluginDiffEditor");
        options.signal?.throwIfAborted();
        return mountPluginDiffEditor(container, options);
      },
      ...((manifest.permissions || []).includes("notification.send") ? { notify: pluginNotify, actions } : {}),
    },
    api,
  };
}

export async function loadPluginRuntime(manifest, state = {}) {
  const key = manifest.id;
  if (runtimes.has(key)) return runtimes.get(key);
  if (manifest.entry?.type !== "js" || !manifest.entry.path) {
    throw new Error(`插件 ${key} 没有 JS entry`);
  }
  const root = manifest.__root || "";
  const path = manifest.entry.path.startsWith("./")
    ? `${root}/${manifest.entry.path.slice(2)}`
    : (manifest.entry.path.includes(":") ? manifest.entry.path : `${root}/${manifest.entry.path}`);
  const source = await fetch(convertFileSrc(path)).then((response) => {
    if (!response.ok) throw new Error(`插件入口加载失败: ${response.status}`);
    return response.text();
  });
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  let module;
  try { module = await import(/* @vite-ignore */ url); }
  finally { URL.revokeObjectURL(url); }
  if (typeof module.activate !== "function") throw new Error(`插件 ${key} 未导出 activate()`);
  const runtime = await module.activate(createPluginContext(manifest, state));
  runtimes.set(key, runtime);
  return runtime;
}

export async function executePluginWorkflow(manifest, workflow, state = {}, payload = {}) {
  const pluginNotify = createPluginNotifier(manifest);
  let timeout;
  const timedOut = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      const error = new Error(`插件 ${manifest.id} 执行超过 ${PLUGIN_EXECUTION_TIMEOUT_MS / 1000} 秒，已终止`);
      stopActionWorker(manifest.id, error);
      reject(error);
    }, PLUGIN_EXECUTION_TIMEOUT_MS);
  });
  let value;
  try {
    value = await Promise.race([executeInActionWorker(manifest, workflow, state, payload), timedOut]);
  } finally {
    clearTimeout(timeout);
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "notification")) {
    return value;
  }
  if (value.ok !== true) throw new Error("Python 结果未成功，忽略其中的通知");
  const result = value.result;
  const notification = value.notification;
  if (payload.allowResultNotification && (manifest.permissions || []).includes("notification.send")) {
    if (!notification || typeof notification !== "object" || Array.isArray(notification)) {
      throw new TypeError("Python 结果 notification 必须是通知对象");
    }
    const { level, ...options } = notification;
    createNotification(level, options);
    await pluginNotify[level](options);
  } else if (payload.allowResultNotification && notification !== undefined) {
    console.warn(`插件 ${manifest.id} 返回了 notification，但未声明 notification.send，已忽略`);
  }
  return result;
}
