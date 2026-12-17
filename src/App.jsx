import "./app.css";
import "./SearchResults.css";
import React, {Suspense} from "react";
import {flushSync} from "react-dom";
import {LogicalPosition} from "@tauri-apps/api/window";
import {PhysicalPosition, PhysicalSize} from "@tauri-apps/api/dpi";
import {
    getCurrentWebviewWindow
} from "@tauri-apps/api/webviewWindow";
import {getCurrentWebview} from "@tauri-apps/api/webview";
import {useCallback, useEffect, useRef, useState} from "react";
import {convertFileSrc, invoke} from "@tauri-apps/api/core";
import {listen} from "@tauri-apps/api/event";
import ScreenshotOverlay from "./panels/ScreenshotOverlay";
import {suspendNativeAppearanceEffect} from "./theme/nativeEffect";
import webImg from "./assets/web.svg";
import baseComponent from "./baseComponent";
import {habitRank, normalizeHabitState, updateHabitState} from "./appHabit";
import {executePluginWorkflow, invalidateAllPluginRuntimes, normalizePluginPath} from "./pluginRuntime";
import {normalizePluginResults} from "./pluginScaffold";
import {schedulePluginExecution} from "./pluginExecution";
import {getAppLocationPath} from "./utils/appLocation";
import ResultContextMenu from "./ResultContextMenu";
import PluginView from "./PluginView";
import ErrorBoundary from "./ErrorBoundary";
import {useLocalStorage} from "react-use";
import {
    getMaterialFileIcon,
    getMaterialFolderIcon,
} from "file-extension-icon-js";
import {
    calcComponent,
    pluginsComponent,
    // SubpageComponent,
    // TemplateComponent,
    webSearchComponent,
    calculateExpression,
    modifyWindowSize,
    getWindowPosition,
    loadCustomComponent,
    initAppHabitDB,
} from "./appServices.jsx";

const SubpageComponent = React.lazy(() =>
    import("./template.jsx").then((mod) => ({default: mod.SubpageComponent}))
);
const TemplateComponent = React.lazy(() =>
    import("./template.jsx").then((mod) => ({default: mod.TemplateComponent}))
);

const loadingResult = (
    <div className="searchResults" role="status" aria-live="polite">
        <div className="templateComponent search-result--utility">
            <div className="templateBaseIcon">…</div>
            <div className="templateContent">
                <div className="templateTitle">加载中…</div>
            </div>
        </div>
    </div>
);

function getResultShortcutNumber(event) {
    const codeMatch = event.code?.match(/^(?:Digit|Numpad)([1-9])$/);
    const keyMatch = event.key?.match(/^([1-9])$/);
    return Number(codeMatch?.[1] || keyMatch?.[1] || 0);
}

const App = () => {
    const [resultMenu, setResultMenu] = useState(null);
    // 键入值
    const [inputValue, setInputValue] = useState("");
    const [searchOffset, setSearchOffset] = useState(0);
    // 组件结构
    const [component, setComponent] = useState("");
    // 手枪组件
    const [pistol, setPistol] = useState("");
    // 组件信息
    const [componentInfo, updateComponentInfo] = useState("");
    // 搜索组件结果数组
    const [keywordComponent, setKeywordComponent] = useState([]);
    useEffect(() => setResultMenu(null), [keywordComponent]);

    const showResultContextMenu = (event, index) => {
        const item = keywordComponent[index];
        if (item?.type !== "app") return;
        event.preventDefault();
        event.stopPropagation();
        setSelectedIndex(index);
        setResultMenu({item, x: event.clientX, y: event.clientY});
    };

    const runResultMenuAction = async (action) => {
        const item = resultMenu?.item;
        setResultMenu(null);
        if (!item) return;
        try {
            if (action === "admin") {
                let started;
                try {
                    started = await invoke("open_app_as_admin", {
                        // AppsFolder entries keep the Shell launch URI in data and,
                        // for classic Win32 apps, the real executable in target_path.
                        appPath: item.target_path || item.data,
                        appArguments: item.arguments || "",
                    });
                } catch (error) {
                    // UWP/MSIX entries may not expose an elevated executable.
                    // Preserve the menu action by falling back to normal launch.
                    await invoke("open_app", {
                        appPath: item.data,
                        appName: item.title,
                        appArguments: item.arguments || "",
                    });
                    started = true;
                }
                if (!started) return; // 用户取消 UAC。
                await updateAppHabit(inputValue, item.title);
                await appWindow.hide();
                initStatus();
            } else {
                await invoke("open_explorer", {path: getAppLocationPath(item)});
                await appWindow.hide();
            }
        } catch (error) {
            await invoke("notify", {notification: {
                level: "error", title: "启动失败", message: String(error), durationMs: 4000,
            }}).catch(console.error);
        }
    };
    // 当前选中组件索引
    const [selectedIndex, setSelectedIndex] = useState(-1);
    // 输入状态判断
    const [isComposing, setIsComposing] = useState({status: false, ppos: 0});
    // 输入框组件
    const inputBox = useRef(null);
    const searchRequestId = useRef(0);
    const firstVisibleResultIndex = useRef(0);
    const keyboardModifiersRef = useRef({alt: false, meta: false});
    const windowPosition = useRef(null);
    // 功能键状态
    const [fnDown, setFnDown] = useState(false);
    // 按下按键
    const [keyDown, setKeyDown] = useState(false);
    // 自制插件管理
    const [pluginStatus, setPluginStatus] = useLocalStorage("pluginStatus", {});
    // 自制插件列表
    const [pluginList, setPluginList] = useState({});
    const [pluginsLoading, setPluginsLoading] = useState(true);
    const [pluginsError, setPluginsError] = useState("");
    const [screenshotCapture, setScreenshotCapture] = useState(null);
    const screenshotCaptureRef = useRef(null);
    const screenshotCancelRef = useRef(null);
    const [screenshotResult, setScreenshotResult] = useState(null);
    const screenshotWindowState = useRef(null);
    const [pluginSettingsStatus, setPluginSettingsStatus] = useState({});
    const pluginRefreshId = useRef(0);
    const debugModeRef = useRef(false);

    // 只拉取「必填项是否齐全」的摘要，不把插件的配置值读进前端内存。
    const refreshPluginSettingsStatus = () => {
        invoke("get_plugin_settings_status")
            .then((status) => setPluginSettingsStatus(status && typeof status === "object" ? status : {}))
            .catch(() => setPluginSettingsStatus({}));
    };

    const refreshPlugins = async () => {
        const requestId = ++pluginRefreshId.current;
        setPluginsLoading(true);
        setPluginsError("");
        try {
            await invalidateAllPluginRuntimes();
            const result = await loadCustomComponent();
            if (requestId === pluginRefreshId.current) {
                setPluginList(result);
                refreshPluginSettingsStatus();
            }
            return {ok: true};
        } catch (error) {
            if (requestId === pluginRefreshId.current) setPluginsError(String(error));
            return {ok: false, error: String(error)};
        } finally {
            if (requestId === pluginRefreshId.current) setPluginsLoading(false);
        }
    };

    const restoreScreenshotWindow = async (hide = true) => {
        const previous = screenshotWindowState.current;
        screenshotWindowState.current = null;
        setScreenshotCapture(null);
        screenshotCaptureRef.current = null;
        if (!previous) {
            await suspendNativeAppearanceEffect(false);
            return;
        }
        try {
            await appWindow.setSize(previous.size);
            await appWindow.setPosition(previous.position);
            await appWindow.setAlwaysOnTop(previous.alwaysOnTop);
            if (hide) {
                if (previous.visible) {
                    await appWindow.show();
                    await appWindow.setFocus();
                } else {
                    await appWindow.hide();
                }
            }
        } catch (error) {
            console.warn('恢复截图窗口失败', error);
        } finally {
            await suspendNativeAppearanceEffect(false);
        }
    };

    const waitForScreenshotWindowHidden = async () => {
        // hide() resolves before the Windows compositor has necessarily
        // removed the window from the desktop. Confirm native visibility,
        // then allow one compositor interval to settle.
        for (let attempt = 0; attempt < 30; attempt += 1) {
            if (!(await appWindow.isVisible().catch(() => false))) break;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        await new Promise(resolve => setTimeout(resolve, 150));
    };

    const startScreenshotCapture = async () => {
        console.log("[Screenshot] startScreenshotCapture 被调用");
        if (screenshotCaptureRef.current) {
            console.log("[Screenshot] 截图已在进行中，跳过");
            return;
        }
        const captureId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const captureStartedAt = performance.now();
        const elapsed = startedAt => Math.round((performance.now() - startedAt) * 10) / 10;
        const logStep = (step, startedAt, details = {}) => console.info('[ScreenshotPerf]', {
            captureId,
            step,
            durationMs: elapsed(startedAt),
            totalMs: elapsed(captureStartedAt),
            ...details,
        });
        console.info('[ScreenshotPerf]', {captureId, step: 'start'});
        // Mark the capture as active before hiding the window so the global
        // blur handler does not treat the transition as a normal auto-hide.
        screenshotCaptureRef.current = {pending: true};
        try {
            let stepStartedAt = performance.now();
            await suspendNativeAppearanceEffect(true);
            logStep('suspend-native-appearance', stepStartedAt);

            stepStartedAt = performance.now();
            // 并行获取窗口状态，避免串行等待
            const [size, position, alwaysOnTop, visible] = await Promise.all([
                appWindow.outerSize(),
                appWindow.outerPosition(),
                appWindow.isAlwaysOnTop(),
                appWindow.isVisible()
            ]);
            screenshotWindowState.current = {size, position, alwaysOnTop, visible};
            logStep('read-window-state', stepStartedAt);

            stepStartedAt = performance.now();
            await appWindow.hide();
            logStep('hide-window', stepStartedAt);

            stepStartedAt = performance.now();
            await waitForScreenshotWindowHidden();
            logStep('wait-window-hidden', stepStartedAt);

            stepStartedAt = performance.now();
            const binaryResponse = await invoke('capture_screen_binary', {captureId});
            logStep('native-capture-and-ipc', stepStartedAt, {bytes: binaryResponse.byteLength});

            stepStartedAt = performance.now();
            const binary = binaryResponse instanceof ArrayBuffer
                ? new Uint8Array(binaryResponse)
                : new Uint8Array(binaryResponse.buffer, binaryResponse.byteOffset, binaryResponse.byteLength);
            if (binary.byteLength < 20) throw new Error('截图二进制数据无效');
            const header = new DataView(binary.buffer, binary.byteOffset, 20);
            const capture = {
                width: header.getUint32(0, true),
                height: header.getUint32(4, true),
                left: header.getInt32(8, true),
                top: header.getInt32(12, true),
            };
            const expectedPixelBytes = capture.width * capture.height * 4;
            const pixelOffset = 20;
            const headerValue = header.getUint32(16, true);
            if (!capture.width || !capture.height || !Number.isSafeInteger(expectedPixelBytes) || binary.byteLength !== pixelOffset + expectedPixelBytes) {
                throw new Error('截图像素数据长度无效');
            }
            // Older native builds stored pixel length here; current builds store capture duration.
            if (headerValue !== expectedPixelBytes && headerValue > 60000) {
                throw new Error('截图二进制数据无效');
            }
            capture.nativeCaptureMs = headerValue === expectedPixelBytes ? null : headerValue;
            capture.pixels = binary.subarray(pixelOffset);
            logStep('parse-capture', stepStartedAt, {
                width: capture.width,
                height: capture.height,
                pixelBytes: capture.pixels.length,
                nativeCaptureMs: capture.nativeCaptureMs,
            });

            stepStartedAt = performance.now();
            const canvas = document.createElement('canvas');
            canvas.width = capture.width;
            canvas.height = capture.height;
            const pixels = new Uint8ClampedArray(
                binary.buffer,
                binary.byteOffset + pixelOffset,
                capture.pixels.length,
            );
            const imageData = new ImageData(pixels, capture.width, capture.height);
            const ctx = canvas.getContext('2d');
            logStep('create-canvas-image-data', stepStartedAt);

            stepStartedAt = performance.now();
            ctx.putImageData(imageData, 0, 0);
            logStep('put-image-data', stepStartedAt);

            stepStartedAt = performance.now();
            // 并行执行窗口设置操作
            await Promise.all([
                appWindow.setSize(new PhysicalSize(capture.width, capture.height)),
                appWindow.setPosition(new PhysicalPosition(capture.left, capture.top)),
                appWindow.setAlwaysOnTop(true)
            ]);
            logStep('configure-capture-window', stepStartedAt);

            stepStartedAt = performance.now();
            setScreenshotResult(null);
            logStep('prepare-react-state', stepStartedAt);

            stepStartedAt = performance.now();
            await appWindow.show();
            logStep('show-window', stepStartedAt);

            stepStartedAt = performance.now();
            await focusScreenshotWindow();
            logStep('focus-window', stepStartedAt);
            // 挂载遮罩要放在原生窗口获得焦点之后，否则遮罩的 focus()
            // 可能在窗口隐藏时执行失败，后续 Escape 也就收不到了。
            stepStartedAt = performance.now();
            const captureWithDataUrl = {
                canvas,
                width: capture.width,
                height: capture.height,
                perf: {captureId, startedAt: captureStartedAt},
            };
            screenshotCaptureRef.current = captureWithDataUrl;
            setScreenshotCapture(captureWithDataUrl);
            logStep('dispatch-overlay-render', stepStartedAt);
        } catch (error) {
            console.error('[ScreenshotPerf]', {
                captureId,
                step: 'failed',
                totalMs: elapsed(captureStartedAt),
                error: String(error),
            });
            console.error('[Screenshot] 启动截图失败', error);
            await restoreScreenshotWindow();
        }
    };

    const finishScreenshotSelection = async dataUrl => {
        if (!dataUrl) return;
        try {
            const path = await invoke('save_screenshot', {request: {dataUrl}});
            setScreenshotResult({dataUrl, path});
        } catch (error) {
            setScreenshotResult({dataUrl, error: String(error).replace(/^Error:\s*/, '')});
        }
        // 选区完成后立即恢复主窗口的原始尺寸；结果视图只作为普通 panel 内容显示。
        await restoreScreenshotWindow(true);
        searchRequestId.current += 1;
        setKeywordComponent([]);
        setInputValue("");
        const translationPanel = componentInfoRef.current?.data === "translationComponent"
            ? componentInfoRef.current
            : insidePluginList.translationPluginComponent;
        if (translationPanel) {
            setComponent(createActiveIcon(translationPanel.icon));
            setComponentInfo({...translationPanel, screenshotResult: true});
        }
        // 结果需要内容高度，切换到现有的 expanded panel 预设，避免被 compact 窗口裁掉。
        await modifyWindowSize("expanded");
        await appWindow.show();
        await appWindow.setFocus();
        inputBox.current?.focus();
    };

    const closeScreenshot = async () => {
        if (screenshotResult?.path) {
            await invoke('delete_screenshot', {request: {path: screenshotResult.path}}).catch(() => {});
        }
        setScreenshotResult(null);
        await restoreScreenshotWindow(true);
        await initStatus();
        inputBox.current?.focus();
    };

    const retryScreenshot = async () => {
        const previousPath = screenshotResult?.path;
        // 保留结果页直到 startScreenshotCapture 隐藏窗口；否则卸载后
        // 会短暂显示翻译主页面，并被屏幕捕获进去。
        await startScreenshotCapture();
        if (previousPath) {
            await invoke('delete_screenshot', {request: {path: previousPath}}).catch(() => {});
        }
    };

    const openTranslationPage = async (text = "") => {
        if (screenshotResult?.path) {
            await invoke('delete_screenshot', {request: {path: screenshotResult.path}}).catch(() => {});
        }
        setScreenshotResult(null);
        const translationPanel = componentInfoRef.current?.data === "translationComponent"
            ? componentInfoRef.current
            : insidePluginList.translationPluginComponent;
        if (translationPanel) {
            setComponent(createActiveIcon(translationPanel.icon));
            setComponentInfo({...translationPanel,
                initialText: text,
                autoTranslate: Boolean(text.trim()),
                translationRequestId: Date.now(),
                screenshotResult: false,
            });
        }
        await modifyWindowSize("expanded");
        await appWindow.show();
        await appWindow.setFocus();
        inputBox.current?.focus();
    };
    screenshotCancelRef.current = closeScreenshot;

    const togglePlugin = (pluginId, enable) => {
        const nextStatus = {...pluginStatus, [pluginId]: {...pluginStatus?.[pluginId], enable}};
        localStorage.setItem("pluginStatus", JSON.stringify(nextStatus));
        searchRequestId.current += 1;
        setPluginStatus(nextStatus);
    };

    const [dbList, setDbList] = useLocalStorage("dbList", []);

    const [appDirectory, setAppDirectory] = useState({});

    const [insidePluginList, setInsidePluginList] = useState(pluginsComponent);

    // 带目标插件打开组件库，并由 showComponent 的 pluginConfigId 自动进入该插件的配置页。
    const openPluginConfig = async (plugin) => {
        setKeywordComponent([]);
        setSelectedIndex(0);
        setInputValue("");
        setComponentInfo({...insidePluginList.showPluginComponent, pluginConfigId: plugin.id});
        await modifyWindowSize("expanded");
    };

    const [appHabitDB, setAppHabitDB] = useState(null);

    const [actionParent, setActionParent] = useState({});
    const [activePluginWorkflow, setActivePluginWorkflow] = useState(null);

    // 全局事件监听器只注册一次，使用 ref 读取最新的面板状态，避免闭包持有旧值。
    const componentInfoRef = useRef(componentInfo);
    const initStatusRef = useRef(null);

    function setComponentInfo(nextInfo) {
        // Invalidate searches before React commits the new mode, including empty-input transitions.
        searchRequestId.current += 1;
        componentInfoRef.current = nextInfo;
        if (nextInfo?.type === "panel") {
            setKeywordComponent([]);
            setSelectedIndex(-1);
            setInputValue("");
            if (inputBox.current) inputBox.current.value = "";
        }
        updateComponentInfo(nextInfo);
    }

    // 当前面板（如插件创建向导）需要接管窗口拖放时，在此注册 (path) => void 处理器；
    // 为空则拖入的文件按原路径交给 pistol（插件入参 / 文件搜索 / .py 执行）。
    // Windows 上 WebView2 的原生拖放已被 Tauri 的 drop handler 接管，面板内收不到 HTML5 drop 事件。
    const panelDropHandlerRef = useRef(null);

    const appWindow = getCurrentWebviewWindow();
    const focusScreenshotWindow = async () => {
        await appWindow.setFocus();
        await getCurrentWebview().setFocus();
    };

    // 截图结果页由多个异步状态更新组成。等 React 提交结果页后再恢复
    // WebView 和输入框焦点，避免 finishScreenshotSelection 中过早 focus 被覆盖。
    useEffect(() => {
        if (!screenshotResult) return;
        let cancelled = false;
        const restoreInputFocus = async () => {
            await appWindow.setFocus().catch(() => {});
            await getCurrentWebview().setFocus().catch(() => {});
            if (cancelled) return;
            requestAnimationFrame(() => {
                if (!cancelled) inputBox.current?.focus({preventScroll: true});
            });
        };
        const timer = setTimeout(restoreInputFocus, 50);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [screenshotResult]);

    const handleFirstVisibleResultChange = useCallback((index) => {
        firstVisibleResultIndex.current = index;
    }, []);

    function initStatus(components) {
        if (screenshotResult?.path) {
            invoke('delete_screenshot', {request: {path: screenshotResult.path}}).catch(() => {});
        }
        setScreenshotResult(null);
        let resizePromise;
        // 立即废弃隐藏前尚未返回的搜索，避免它在窗口重新显示后回填旧结果。
        searchRequestId.current += 1;
        setPistol("");
        setSelectedIndex(-1);
        if (!components) {
            setInputValue("");
            // 清空当前面板/结果时，同时恢复主窗口的紧凑尺寸。
            resizePromise = modifyWindowSize("compact");
        } else {
            resizePromise = modifyWindowSize(components.length);
            setSelectedIndex(0);
        }
        setComponent(null);
        setComponentInfo("");
        setActivePluginWorkflow(null);
        setKeywordComponent(components || []);
        setIsComposing({status: false, ppos: 0});
        setFnDown(false);
        firstVisibleResultIndex.current = 0;
        return resizePromise;
    }

    initStatusRef.current = initStatus;

    const toggleDebugMode = async () => {
        debugModeRef.current = !debugModeRef.current;
        const enabled = debugModeRef.current;
        try {
            await invoke("notify", {
                notification: {
                    level: enabled ? "success" : "info",
                    title: enabled ? "已开启调试模式" : "已关闭调试模式",
                    message: enabled ? "F12、右键和开发者工具快捷键已恢复。" : "F12、右键和开发者工具快捷键已禁用。",
                    durationMs: 3000,
                },
            });
        } catch (error) {
            console.warn("调试模式通知发送失败", error);
        }
    };
    // 窗口拖放由 Rust 侧的 win-file-drop 插件接管：它注入脚本把 File 交给宿主解析成真实路径，
    // 再以 tauri://drag-drop 事件发回来（见下方 unListenFileDrop）。这里不再自己解析 dataTransfer。
    async function handleKeyDown(event) {
        if (import.meta.env.PROD && event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "u") {
            event.preventDefault();
            event.stopPropagation();
            await toggleDebugMode();
            return;
        }

        // 处理键盘按下
        setKeyDown(event);
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.altKey || event.metaKey || event.key === "Alt" || event.key === "Meta") {
            setFnDown(true);
        }
        if (componentInfoRef.current?.type === "panel") {
            // panel 仍由主输入框接收键盘事件；Tab 交给浏览器进入 panel 内部控件。
            if (event.key !== "Tab") event.preventDefault();
            if (event.key === "Escape" && isComposing.ppos === 0) {
                // workspace 内部页面（例如插件创建/编辑器）自己处理 Esc，
                // 不要让宿主的全局处理器直接清空 panel。
                if (document.getElementById("mainDiv")?.dataset.windowMode === "workspace") return;
                initStatusRef.current?.();
                setTimeout(() => inputBox.current?.focus(), 50);
            }
            return;
        }
        const altOrMetaPressed = event.altKey || event.metaKey ||
            keyboardModifiersRef.current.alt || keyboardModifiersRef.current.meta;
        if (event.key === "Enter") {
            if (keywordComponent) {
                event.preventDefault();
                if (event.repeat) return;
                await confirmComponentSelected(undefined, {
                    openContainingFolder: altOrMetaPressed,
                });
            }
        } else if (event.key === "Tab" && component) {
            // 当按下TAB键时，将焦点移动到下一个输入框
            event.preventDefault();
            let inputs = document.querySelectorAll("input");
            for (var i = 0; i < inputBox.length; i++) {
                if (document.activeElement === inputs[i]) {
                    break;
                }
            }
            if (i === inputBox.length - 1) {
                i = 0;
            } else {
                i++;
            }
            console.log(i);
            inputs[i].focus();
        } else if (event.key === "Escape" && isComposing.ppos === 0) {
            // 当按下ESC键时，清空输入框和组件
            setActivePluginWorkflow(null);
            if (inputValue) {
                setKeywordComponent([]);
                setInputValue("");
                if (componentInfo.type !== "panel") {
                    await modifyWindowSize("compact");
                }
            } else if (pistol) {
                setPistol("");
                setKeywordComponent([]);
                await modifyWindowSize("compact");
            } else if (component) {
                setComponent(null);
                setComponentInfo("");
                await modifyWindowSize("compact");
            } else {
                setComponent(null);
                setComponentInfo("");
                await modifyWindowSize("compact");
            }
        } else if (
            event.code === "Tab" &&
            (event.target.value === "" || event.target.value === " ") &&
            !component
        ) {
            // 当Tab被按下时，如果输入框为空，则进入文件搜索模式
            event.preventDefault();
            event.target.value = "";
            let icon = createActiveIcon(insidePluginList.searchFileComponent.icon);
            setComponent(icon);
            setComponentInfo(insidePluginList.searchFileComponent);
        } else if (
            inputBox.current.value.length === 1 &&
            event.key === "Backspace"
        ) {
            // 交互式插件统一使用 Escape 退出；Backspace 只负责编辑输入内容。
            if (activePluginWorkflow) return;
            setKeywordComponent([]);
            if (componentInfo.type !== "panel") {
                await modifyWindowSize("compact");
            }
        } else if (
            inputBox.current.value.length === 0 &&
            isComposing.ppos === 0 &&
            event.key === "Backspace"
        ) {
            if (pistol) {
                setPistol("");
                setKeywordComponent([]);
                await modifyWindowSize("compact");
            } else {
                if (activePluginWorkflow) return;
                setComponent(null);
                setComponentInfo("");
                setKeywordComponent([]);
                await modifyWindowSize("compact");
            }
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            if (selectedIndex > 0) {
                setSelectedIndex(selectedIndex - 1);
            } else {
                setSelectedIndex(keywordComponent.length - 1);
            }
        } else if (event.key === "ArrowDown") {
            event.preventDefault();
            if (selectedIndex >= keywordComponent.length - 1) {
                setSelectedIndex(0);
            } else {
                setSelectedIndex(selectedIndex + 1);
            }
        } else if (event.metaKey || event.altKey) {
            const shortcutNumber = getResultShortcutNumber(event);
            if (shortcutNumber && !event.repeat) {
                event.preventDefault();
                const targetIndex = firstVisibleResultIndex.current + shortcutNumber - 1;
                if (targetIndex >= 0 && targetIndex < keywordComponent.length) {
                    await confirmComponentSelected(targetIndex);
                }
            }
        }
        if (!isComposing.status && isComposing.ppos !== 0) {
            setIsComposing({status: false, ppos: 0});
        }
    }

    const getAppHabit = async (keyword) => {
        // 获取用户习惯热度；旧版 {应用名: 分数} 数据会在读取时自动兼容。
        try {
            const res = await appHabitDB.getDataByKey(keyword);
            return normalizeHabitState(JSON.parse(res[0]?.habitData || "{}"));
        } catch (err) {
            console.log("获取数据失败[appHabitDB]==>", err);
            return normalizeHabitState({});
        }
    };

    const updateAppHabit = async (keyword, appName) => {
        try {
            const habitData = updateHabitState(await getAppHabit(keyword), appName);
            return appHabitDB.update({
                keyword,
                habitData: JSON.stringify(habitData),
            });
        } catch (err) {
            return console.log("更新数据失败[appHabitDB]==>", err);
        }
    };

    const initPoi = async () => {
        let window_position = await windowPosition.current;
        await appWindow.setPosition(
            new LogicalPosition(window_position.x, window_position.y)
        );
    };

    const runActivePluginWorkflow = async (active, text) => {
        const {plugin, workflow} = active;
        const response = await executePluginWorkflow(
            plugin,
            workflow,
            {text, file: pistol, ui: {close: () => initStatus()}},
            {text, file: pistol, allowResultNotification: false}
        );
        return normalizePluginResults(response, plugin.name).map((item) => ({
            ...item,
            icon: item.icon || workflow.icon || "JS",
        }));
    };

    const createActiveIcon = (icon) => {
        if (typeof icon === "string") {
            return <div className="activateComponent activateComponent--active"
                        data-tauri-drag-region>{icon.slice(0, 4)}</div>;
        }
        if (!React.isValidElement(icon)) return icon;
        return React.cloneElement(icon, {
            className: `${icon.props?.className || "activateComponent"} activateComponent--active`,
            style: {...(icon.props?.style || {}), height: "38px"},
        });
    };

    async function confirmComponentSelected(index, {openContainingFolder = false} = {}) {
        // 组件确认选择后
        let currentComponent =
            keywordComponent[index !== undefined ? index : selectedIndex];
        console.log(currentComponent);
        if (!currentComponent) return;
        const plugin = currentComponent.pluginId && pluginList[currentComponent.pluginId];
        if (currentComponent.pluginId && (!plugin || plugin.__error || pluginStatus?.[currentComponent.pluginId]?.enable === false)) return;
        // 必填配置缺失时不执行插件，直接带用户去该插件的配置页，避免被误判成插件故障。
        if (plugin && ["action", "python"].includes(currentComponent.type) &&
            pluginSettingsStatus?.[plugin.id]?.configured === false) {
            await openPluginConfig(plugin);
            return;
        }
        if (plugin && ["action", "python"].includes(currentComponent.type) && plugin.entry?.type === "js") {
            if (currentComponent.interactive) {
                searchRequestId.current += 1;
                setKeywordComponent([]);
                setSelectedIndex(-1);
                setActivePluginWorkflow({plugin, workflow: currentComponent});
                setComponent(createActiveIcon(currentComponent.icon));
                setComponentInfo({...currentComponent, type: "input-panel"});
                setInputValue("");
                return;
            }
            try {
                const result = await executePluginWorkflow(plugin, currentComponent,
                    {text: inputValue, file: pistol, ui: {close: () => initStatus()}},
                    {text: inputValue, file: pistol, allowResultNotification: true});
                const results = normalizePluginResults(result, plugin.name);
                if (results.length) initStatus(results); else initStatus();
            } catch (error) {
                initStatus([{
                    type: "result",
                    title: "插件执行失败",
                    desc: String(error),
                    icon: "ERROR",
                    data: String(error)
                }]);
            }
            return;
        }
        if (plugin && currentComponent.type === "panel") {
            await updateAppHabit(inputValue, currentComponent.title || plugin.name);
            setComponent(createActiveIcon(currentComponent.icon));
            setComponentInfo({...currentComponent, pluginManifest: plugin});
            setInputValue("");
            await modifyWindowSize("expanded");
            return;
        }
        if (currentComponent.type === "input-panel") {
            await updateAppHabit(inputValue, currentComponent.title);
            if (typeof currentComponent.icon == "string") {
                setComponent(
                    <div className="activateComponent" data-tauri-drag-region>
                        {currentComponent.icon.slice(0, 4)}
                    </div>
                );
            } else {
                setComponent(createActiveIcon(currentComponent.icon));
            }
            setComponentInfo(currentComponent);
            setInputValue("");
            inputBox.current.focus();
        } else if (currentComponent.type === "panel") {
            await updateAppHabit(inputValue, currentComponent.title);
            // 设置子页面的图标
            if (typeof currentComponent.icon == "string") {
                setComponent(
                    <div className="activateComponent" data-tauri-drag-region>
                        {currentComponent.icon.slice(0, 4)}
                    </div>
                );
            } else {
                setComponent(createActiveIcon(currentComponent.icon));
            }
            setComponentInfo(currentComponent);
            setInputValue("");
            await modifyWindowSize("expanded");
        } else if (currentComponent.type === "result") {
            await appWindow.hide();
            await invoke("clipboard_control", {
                text: currentComponent.data.toString(),
                control: "write",
                paste: true,
                dataType: "text",
            });
        } else if (currentComponent.type === "app") {
            if (!openContainingFolder) {
                await updateAppHabit(inputValue, currentComponent.title);
                console.log(currentComponent);
                await invoke("open_app", {
                    appPath: currentComponent.data,
                    appName: currentComponent.title,
                    appArguments: currentComponent.arguments || "",
                });
                await appWindow.hide();
                initStatus();
            } else {
                const locationPath = getAppLocationPath(currentComponent);
                if (!locationPath) return;
                await invoke("open_explorer", {
                    path: locationPath,
                });
                await appWindow.hide();
            }
        } else if (currentComponent.type === "url") {
            console.log("打开网页");
            await invoke("open_url", {url: currentComponent.data});
            await appWindow.hide();
        } else if (currentComponent.type === "search") {
            await invoke("open_url", {url: currentComponent.data});
            await appWindow.hide();
        } else if (currentComponent.type === "action") {
            const handle = async (component) => {
                let scriptPath = component.data,
                    scriptParams = "",
                    result;
                if (component.script) {
                    scriptPath = component.script.data;
                    scriptParams = component.data || "";
                    component.action = component.script.action;
                    component.params = component.script.params || {};
                }
                if (
                    scriptPath &&
                    (scriptPath?.startsWith("./") || scriptPath?.[1] !== ":")
                ) {
                    scriptPath = scriptPath.replace("./", "");
                    scriptPath =
                        scriptPath[0] === "/"
                            ? scriptPath.substring(1, scriptPath.length)
                            : scriptPath;
                    scriptPath = `${component.pluginRoot || appDirectory["plugins"] + "/" + component.pluginName}/${scriptPath}`;
                }
                try {
                    if (scriptPath) {
                        result = await baseComponent["action_" + component.action](
                            scriptPath,
                            scriptParams || inputValue.split(" ")
                        );
                    } else {
                        let input_value = scriptParams;
                        if (!input_value) {
                            let kg_index =
                                input_value.indexOf(" ") !== -1 ? input_value.indexOf(" ") : 0;
                            input_value = inputValue.substring(kg_index + 1);
                        }
                        result = await baseComponent["action_" + component.action](
                            input_value,
                            component.params
                        );
                    }
                } catch (e) {
                    let res = {
                        type: "result",
                        title: e.toString(),
                        desc: e.toString().slice(0, 100),
                        icon: "ERROR",
                        data: e.toString(),
                    };
                    return initStatus([res]);
                }
                if (!result) {
                    await appWindow.hide();
                    return initStatus();
                }
                result.data = JSON.parse(result.data);
                let items = [];
                for (let info of result.data.items) {
                    let item = {
                        type: component.next?.type || "result",
                        title: info.title,
                        desc: info.subtitle,
                        icon: component.icon,
                        data: info.arg,
                        script: component.next,
                    };
                    items.push(item);
                }
                initStatus(items);
                console.log(items);
            };
            handle(currentComponent);
        } else if (currentComponent.type === "file") {
            if (!openContainingFolder) {
                await invoke("open_file", {filePath: currentComponent.data});
            } else {
                await invoke("open_explorer", {
                    path: currentComponent.data,
                });
            }
            await appWindow.hide();
            initStatus();
        } else {
            setKeywordComponent([]);
        }
    }

    useEffect(() => {
        // Windows/WebView2 treats Alt as a request to activate the native menu.
        // Cancel its default action in capture phase while allowing the event to
        // bubble to the app's React handler for Alt+Enter and Alt+number actions.
        const platform = navigator.userAgentData?.platform || navigator.platform || "";
        const isWindows = /^win/i.test(platform);

        const preventNativeAltMenu = (event) => {
            const isAltKey = event.key === "Alt" || event.code === "AltLeft" || event.code === "AltRight";
            const isMetaKey = event.key === "Meta" || event.code === "MetaLeft" || event.code === "MetaRight";
            if (event.type === "keydown") {
                if (isAltKey) keyboardModifiersRef.current.alt = true;
                if (isMetaKey) keyboardModifiersRef.current.meta = true;
            } else if (event.type === "keyup") {
                if (isAltKey) keyboardModifiersRef.current.alt = false;
                if (isMetaKey) keyboardModifiersRef.current.meta = false;
            }
            if (!isWindows) return;
            const isAltModifier = isAltKey;
            const isAltShortcut = event.altKey && (
                event.key === "Enter" ||
                event.key === "ArrowUp" ||
                event.key === "ArrowDown" ||
                /^(?:Digit|Numpad)[1-9]$/.test(event.code || "")
            );
            if (isAltModifier || isAltShortcut) event.preventDefault();
        };

        document.addEventListener("keydown", preventNativeAltMenu, true);
        document.addEventListener("keyup", preventNativeAltMenu, true);
        const clearModifiers = () => {
            keyboardModifiersRef.current.alt = false;
            keyboardModifiersRef.current.meta = false;
        };
        window.addEventListener("blur", clearModifiers);
        return () => {
            document.removeEventListener("keydown", preventNativeAltMenu, true);
            document.removeEventListener("keyup", preventNativeAltMenu, true);
            window.removeEventListener("blur", clearModifiers);
        };
    }, []);

    useEffect(() => {
        // 只在生产构建中禁用浏览器调试入口；开发环境保留 F12 便于调试。
        if (!import.meta.env.PROD) return;

        const preventContextMenu = (event) => {
            if (debugModeRef.current) return;
            event.preventDefault();
        };
        const preventDevToolsShortcuts = (event) => {
            const key = event.key.toLowerCase();
            const blocked =
                key === "f12" ||
                ((event.ctrlKey || event.metaKey) && event.shiftKey && ["i", "j", "c"].includes(key)) ||
                ((event.ctrlKey || event.metaKey) && key === "u" && !event.shiftKey);

            if (blocked) {
                event.preventDefault();
                // 录制框需接收组合键，但仍禁止浏览器执行调试快捷键的默认行为。
                if (!event.target?.closest?.('.hotkeys-input')) event.stopPropagation();
            }
        };

        document.addEventListener("contextmenu", preventContextMenu);
        document.addEventListener("keydown", preventDevToolsShortcuts, true);

        return () => {
            document.removeEventListener("contextmenu", preventContextMenu);
            document.removeEventListener("keydown", preventDevToolsShortcuts, true);
        };
    }, []);

    const focusPanelInputIfNeeded = () => {
        const panelRoot = document.getElementById("subPageFrame");
        const activeElement = document.activeElement;
        // 子组件通过 autoFocus 已将焦点交给自己的控件时，不要再抢回主输入框。
        if (panelRoot?.contains(activeElement) && activeElement !== panelRoot) return;
        inputBox.current?.focus({preventScroll: true});
    };

    useEffect(() => {
        // Panel 内有 autoFocus 控件时尊重组件焦点；没有时主输入框继续接收键盘快捷键。
        if (componentInfo.type !== "panel" || componentInfo.data === "todoComponent") return;
        const timer = setTimeout(focusPanelInputIfNeeded, 50);
        return () => clearTimeout(timer);
    }, [componentInfo]);

    useEffect(() => {
        // 文件拖放识别
        const fetchData = async () => {
            if (pistol.split(".").pop() === "py") {
                let result = await invoke("run_python_script", {scriptPath: pistol});
                if (result.success === "true") {
                    try {
                        let data = JSON.parse(result.data);
                        data = data.items;
                        await modifyWindowSize(data.length);
                        setKeywordComponent(data);
                        setSelectedIndex(0);
                    } catch (e) {
                        console.error(e);
                        setKeywordComponent([
                            {
                                title: "Error",
                                type: "result",
                                icon: "E",
                                data: e,
                                desc: e.replace(/\n/g, ""),
                            },
                        ]);
                        await modifyWindowSize(1);
                        setSelectedIndex(0);
                    }
                } else {
                    setKeywordComponent([
                        {
                            title: "Error",
                            type: "result",
                            icon: "E",
                            data: result.data,
                            desc: result.data.replace(/\n/g, ""),
                        },
                    ]);
                    await modifyWindowSize(1);
                    setSelectedIndex(0);
                }
            }
        };
        fetchData();
    }, [pistol]);

    useEffect(() => {
        // 输入框内容提交
        if (componentInfo?.type === "panel") return;
        const requestId = ++searchRequestId.current;
        const isCurrent = () => requestId === searchRequestId.current && componentInfoRef.current?.type !== "panel";

        function calculator() {
            let calc_result = calculateExpression(inputValue);
            if (calc_result !== false) {
                return calcComponent(calc_result, inputValue);
            }
        }

        function isValidURL(url) {
            const urlPattern =
                /^(https?:\/\/)?(www\.)?((([0-9]{1,3}\.){3}[0-9]{1,3})|([a-zA-Z0-9-]+\.[a-zA-Z]{2,}))([a-zA-Z0-9\-._~:/?#[\]@!$&'()*+,;=%]*)$/;
            return urlPattern.test(url);
        }

        const fetchData = async () => {
            if (!isCurrent()) return;
            if (inputBox.current) {
                inputBox.current.value = inputValue;
            }
            let searchType = "app";
            if (componentInfo?.title === "文件搜索") {
                searchType = "file";
            } else if (componentInfo?.type) {
                searchType = componentInfo.title;
            } else if (!componentInfo && pistol) {
                searchType = "pistol";
            }
            const isAppSearch = searchType === "app" || searchType === "pistol";
            let result = [];
            if (activePluginWorkflow) {
                try {
                    const {plugin, workflow} = activePluginWorkflow;
                    if (pluginStatus?.[plugin.id]?.enable === false || !pluginList[plugin.id]) return;
                    if (workflow.skipEmptyInput && !inputValue.trim()) {
                        result = [];
                    } else {
                        result = await schedulePluginExecution(`${plugin.id}:${workflow.id}`,
                            () => runActivePluginWorkflow(activePluginWorkflow, workflow.skipEmptyInput ? inputValue : inputValue.trim()), isCurrent);
                    }
                } catch (error) {
                    result = [{
                        type: "result",
                        title: "插件执行失败",
                        desc: String(error),
                        icon: "ERROR",
                        data: String(error),
                    }];
                }
                if (!isCurrent()) return;
                await modifyWindowSize(result.length || "compact");
                if (!isCurrent()) return;
                setKeywordComponent(result);
                setSelectedIndex(0);
                return;
            }
            // 输入有值且不在输入状态时,进行搜索
            if (inputValue.trim() && !isComposing.status) {
                if (inputValue.trim() === "reIndex") {
                    return await invoke("create_file_index", {});
                }
                if (inputValue.trim() === "reApp") {
                    return await invoke("create_app_index", {});
                }
                // 计算器组件，在没有选择组件时，尝试计算
                if (isAppSearch) {
                    let calc_result = calculator();
                    if (calc_result) {
                        result.push(calc_result);
                    }
                    // 判断输入的是不是网址
                    if (isValidURL(inputValue)) {
                        result.push({
                            title: inputValue,
                            type: "url",
                            icon: <img alt={"web"} src={webImg}></img>,
                            data: inputValue,
                            desc: "使用默认浏览器打开url",
                        });
                    }
                }
                // 如果是搜索app时，尝试获取缓存
                let query_result;

                if (
                    searchType === "file" &&
                    Date.now() - (window.searchFileCache[inputValue]?.time || 0) < 10000
                ) {
                    query_result = window.searchFileCache[inputValue]?.data || [];
                } else {
                    query_result = await invoke("search_keyword", {
                        componentName: componentInfo?.title || "",
                        inputValue,
                        offset: searchOffset,
                    });
                }
                if (!isCurrent()) return;
                // const pinyinMatches = [];
                // const otherMatches = [];

                //* 匹配内部插件
                if (isAppSearch) {
                    for (let pluginName in insidePluginList) {
                        let plugin = insidePluginList[pluginName];
                        const keywords = Array.isArray(plugin.keywords) ? plugin.keywords : [];
                        if (
                            plugin.title.startsWith(inputValue) ||
                            plugin.desc.startsWith(inputValue) ||
                            keywords.some((keyword) => keyword.startsWith(inputValue))
                        ) {
                            result.push(plugin);
                        }
                    }
                    // 匹配自定义插件组件
                    for (let pluginName in pluginList) {
                        if (pluginStatus?.[pluginName]?.enable === false || pluginList[pluginName].__error) {
                            continue;
                        }
                        let plugin = pluginList[pluginName];
                        let workflows = plugin.workflows || plugin.workflow || [];
                        for (let workflow of workflows) {
                            const keywords = workflow.keywords || (workflow.keyword ? [workflow.keyword] : []);
                            if (keywords.some((keyword) => keyword?.startsWith(inputValue))) {
                                workflow = {...workflow};
                                workflow.type = workflow.type || "action";
                                workflow.action = workflow.action || workflow.handler;
                                workflow.pluginName = pluginName;
                                workflow.pluginId = plugin.__pluginId || plugin.id || pluginName;
                                workflow.pluginRoot = plugin.__root;
                                workflow.pluginTitle = plugin.name || plugin.title || pluginName;
                                if (typeof workflow.icon !== "object") {
                                    let icon, src;
                                    if (workflow.icon?.startsWith("./")) {
                                        icon = workflow.icon.replace("./", "");
                                    } else {
                                        icon = workflow.icon || "";
                                        icon =
                                            icon[0] === "/" ? icon.substring(1, icon.length) : icon;
                                    }
                                    if (icon[1] === ":") {
                                        src = convertFileSrc(icon);
                                    } else {
                                        src = convertFileSrc(
                                            `${normalizePluginPath(plugin.__root)}/${icon}`
                                        );
                                    }
                                    workflow.icon = (
                                        <img
                                            alt={"i"}
                                            src={src}
                                            className={"activateComponent"}
                                            data-tauri-drag-region
                                        />
                                    );
                                    workflow.parent = pluginName;
                                }
                                result.push(workflow);
                            }
                        }
                    }
                }
                //* 匹配搜索结果
                try {
                    for (let item of query_result) {
                        if (item.title !== "" || item.File !== undefined) {
                            if (isAppSearch) {
                                item = item.File;
                                if (typeof item.icon === "string") {
                                    item.icon = (
                                        <img
                                            src={`data:image/png;base64,${item.icon}`}
                                            style={{width: "100%"}}
                                        ></img>
                                    );
                                }
                                item.data = item.path;
                                item.type = "app";
                                result.push(item);
                            }
                            if (searchType === "file") {
                                item = item.File;
                                item.data = item.path;
                                item.desc = item.path;
                                item.type = "file";
                                if (item.file_type === "folder") {
                                    item.icon = (
                                        <img
                                            src={getMaterialFolderIcon(item.file_type)}
                                            style={{width: "100%"}}
                                        ></img>
                                    );
                                } else {
                                    item.icon = (
                                        <img
                                            src={getMaterialFileIcon(item.file_type)}
                                            style={{width: "100%"}}
                                        ></img>
                                    );
                                }
                                result.push(item);
                            }
                        }
                    }

                    // 对匹配项进行排序
                    // 排序拼音匹配项
                    // pinyinMatches.sort((a, b) => a.index - b.index);
                    // 排序其他匹配项
                    // otherMatches.sort((a, b) => a.index - b.index);
                    // 合并结果
                    // result = [...result, ...pinyinMatches.map(match => match.item), ...otherMatches.map(match => match.item)].slice(0, 9);

                    if (result.length === 0 && isAppSearch) {
                        result = webSearchComponent(inputValue);
                        const pathInfo = await invoke("resolve_search_path", {input: inputValue});
                        if (!isCurrent()) return;
                        if (pathInfo) {
                            const fileType = pathInfo.isDirectory ? "folder" : pathInfo.path.split(".").pop();
                            result.unshift({
                                title: pathInfo.isDirectory ? "打开文件夹" : "打开文件",
                                desc: pathInfo.path,
                                data: pathInfo.path,
                                path: pathInfo.path,
                                type: "file",
                                file_type: fileType,
                                icon: <img alt="" src={pathInfo.isDirectory
                                    ? getMaterialFolderIcon(fileType)
                                    : getMaterialFileIcon(fileType)} style={{width: "100%"}}/>,
                            });
                        }
                    } else {
                        // 有结果时按该关键词下的使用积分和最近使用时间进行稳定重排。
                        if (isAppSearch) {
                            const habit = await getAppHabit(inputValue);
                            const habitNow = Date.now();
                            result.sort(
                                (a, b) =>
                                    habitRank(habit, b.title, habitNow) -
                                    habitRank(habit, a.title, habitNow)
                            );
                        }
                    }
                } catch (e) {
                    console.log("错误:", e);
                }
                // 当前组件类型不为小窗组件时改变窗口大小
                if (!isCurrent()) return;
                await modifyWindowSize(result.length || "compact");
            } else {
                if (!isCurrent()) return;
                await modifyWindowSize("compact");
            }
            if (!isCurrent()) return;
            setKeywordComponent(result);
            setSelectedIndex(0);
        };

        // 仅保留很短的防抖；查询本身在 Rust 后台线程执行，避免阻塞输入事件。
        const timer = setTimeout(() => {
            fetchData();
        }, activePluginWorkflow?.workflow.debounceMs === 200 ? 200 : 80);

        return () => {
            clearTimeout(timer);
            searchRequestId.current += 1;
        };
    }, [inputValue, activePluginWorkflow, pluginList, pluginStatus]);

    useEffect(() => {
        // 监听窗口失去焦点 隐藏窗口
        let updateCacheTime;
        const unListenAutoHide = appWindow.onFocusChanged((event) => {
            console.log("当前组件的信息", componentInfoRef.current);
            if (event.payload === false && !screenshotCaptureRef.current && componentInfoRef.current?.type !== "panel") {
                const hideWindow = async () => {
                    console.info("[wake] hiding window after focus loss");
                    await appWindow.hide();
                    if (screenshotCaptureRef.current || componentInfoRef.current?.type === "panel") return;
                    await modifyWindowSize("compact");
                };
                // ? 正式启用
                hideWindow().then();
            }
        });
        // const appWindow = getCurrent();
        // console.log(appWindow);

        // if (appWindow) {
        //   appWindow.listen("tauri://focus", () => {
        //     console.log("窗口获取焦点");
        //   });

        //   appWindow.listen("tauri://blur", () => {
        //     console.log("窗口失去焦点");
        //   });
        // }
        const webview = getCurrentWebview();
        const focusInput = async () => {
            if (componentInfoRef.current?.type === "panel") return;
            await webview.setFocus();
            setTimeout(() => {
                inputBox.current?.focus();
            }, 50);
        };
        const focusPanelInputAfterWake = async () => {
            // Alt+Space 恢复 native 窗口后，WebView 需要显式恢复一次键盘焦点。
            // 只从明确的唤醒事件调用；优先保留 panel 内 autoFocus 控件的焦点。
            await webview.setFocus();
            setTimeout(focusPanelInputIfNeeded, 50);
        };
        // window.onVisibleChanged(({ payload }) => {
        //   if (payload === true) {
        //     console.log("窗口变为可见，尝试聚焦输入框");
        //     setTimeout(() => {
        //       inputBox.current?.focus();
        //     }, 50);
        //   }
        // });

        const unListenShowRequest = listen("window-show-request", async () => {
            console.info("[wake] show request", {panel: componentInfoRef.current?.type === "panel"});
            try {
                if (componentInfoRef.current?.type === "panel") {
                    const mode = document.getElementById("mainDiv")?.dataset.windowMode;
                    await modifyWindowSize(mode === "workspace" ? "workspace" : "expanded");
                    await appWindow.show();
                    await appWindow.setFocus();
                    await focusPanelInputAfterWake();
                } else {
                    let resizePromise;
                    flushSync(() => {
                        resizePromise = initStatusRef.current?.();
                    });
                    if (inputBox.current) inputBox.current.value = "";
                    await resizePromise;
                    await appWindow.show();
                    await appWindow.setFocus();
                    await focusInput();
                }
                console.info("[wake] window shown and focused");
            } catch (error) {
                console.error("[wake] show request failed", error);
            }
        });
        const unListenClipboardShowRequest = listen("clipboard-show-request", async () => {
            flushSync(() => initStatusRef.current?.());
            const clipboard = insidePluginList.clipboardPluginComponent;
            setComponent(createActiveIcon(clipboard.icon));
            setComponentInfo(clipboard);
            await modifyWindowSize("expanded");
            await appWindow.show();
            await appWindow.setFocus();
            await focusPanelInputAfterWake();
        });
        const unListenTranslationSelectionRequest = listen("translation-selection-request", async ({payload}) => {
            const text = typeof payload === "string" ? payload : "";
            const translation = insidePluginList.translationPluginComponent;
            if (!translation) return;
            flushSync(() => initStatusRef.current?.());
            setComponent(createActiveIcon(translation.icon));
            setComponentInfo({
                ...translation,
                initialText: text.trim() ? text : "",
                autoTranslate: Boolean(text.trim()),
                translationRequestId: Date.now(),
            });
            await modifyWindowSize("expanded");
            await appWindow.show();
            await appWindow.setFocus();
            await focusPanelInputAfterWake();
        });
        const unListenTranslationScreenshotRequest = listen("translation-screenshot-request", () => {
            console.log("[Screenshot] 收到截图请求事件");
            const translation = insidePluginList.translationPluginComponent;
            if (translation) {
                flushSync(() => {
                    searchRequestId.current += 1;
                    setKeywordComponent([]);
                    setSelectedIndex(-1);
                    setInputValue("");
                    setActivePluginWorkflow(null);
                    setComponent(createActiveIcon(translation.icon));
                    setComponentInfo(translation);
                });
            }
            startScreenshotCapture();
        });

        const showTrayPanel = async (panelKey) => {
            flushSync(() => initStatusRef.current?.());
            const panel = insidePluginList[panelKey];
            if (!panel) return;
            setComponent(createActiveIcon(panel.icon));
            setComponentInfo(panel);
            await modifyWindowSize("expanded");
            await appWindow.show();
            await appWindow.setFocus();
            await focusPanelInputAfterWake();
        };
        const unListenSettingsShowRequest = listen("settings-show-request", () => showTrayPanel("settingPluginComponent"));
        const unListenComponentsShowRequest = listen("components-show-request", () => showTrayPanel("showPluginComponent"));
        const unListenOnboardingMainResetRequest = listen("onboarding-main-reset-request", async () => {
            let resizePromise;
            flushSync(() => {
                resizePromise = initStatusRef.current?.();
            });
            if (inputBox.current) inputBox.current.value = "";
            await resizePromise;
            await appWindow.hide();
        });
        const handleGlobalKeyDown = (event) => {
            // ScreenshotOverlay normally handles Escape in capture phase. Keep
            // a host-level fallback for the short period before it owns focus.
            if (screenshotCaptureRef.current) {
                event.preventDefault();
                if (event.key === "Escape") {
                    event.stopPropagation();
                    screenshotCancelRef.current?.();
                }
                return;
            }
            if (componentInfoRef.current?.type === "panel") {
                if (event.key === "Escape" && isComposing.ppos === 0) {
                    event.preventDefault();
                    if (document.getElementById("mainDiv")?.dataset.windowMode === "workspace") return;
                    initStatusRef.current?.();
                    setTimeout(() => inputBox.current?.focus(), 50);
                }
                return;
            }
            inputBox.current?.focus();
        };

        document.addEventListener("keydown", handleGlobalKeyDown);

        // Tauri v2 的窗口拖放事件是 tauri://drag-drop，payload 形如 { paths: [...], position }；
        // v1 的 tauri://file-drop 在 v2 中已不再发出，监听它永远不会触发。
        const unListenFileDrop = listen("tauri://drag-drop", (event) => {
            const [path] = event.payload?.paths ?? [];
            if (!path) return;
            // 面板（如插件创建向导）接管拖放时优先交给它，避免误设 pistol。
            const panelHandler = panelDropHandlerRef.current;
            if (panelHandler) {
                panelHandler(path);
                return;
            }
            setPistol(path);
            if (componentInfoRef.current?.type !== "panel") {
                inputBox.current?.focus();
            }
        });

        const unListenFileIndex = listen("file_index_count", (event) => {
            const {payload} = event;
            console.log(payload);
        });

        // 输入框获取焦点
        inputBox.current.focus();

        initAppHabitDB(appHabitDB, setAppHabitDB, dbList, setDbList);

        // 读取本地组件库，查看注册状态
        refreshPlugins();
        if (!windowPosition.current) {
            windowPosition.current = getWindowPosition();
        }

        window.searchFileCache = {};
        invoke("get_app_dir", {}).then((result) => {
            setAppDirectory(result);
        });

        return () => {
            unListenShowRequest.then((f) => f());
            unListenClipboardShowRequest.then((f) => f());
            unListenTranslationSelectionRequest.then((f) => f());
            unListenTranslationScreenshotRequest.then((f) => f());
            unListenSettingsShowRequest.then((f) => f());
            unListenComponentsShowRequest.then((f) => f());
            unListenOnboardingMainResetRequest.then((f) => f());
            unListenAutoHide.then((f) => f());
            unListenFileDrop.then((f) => f());
            unListenFileIndex.then((f) => f());
            document.removeEventListener("keydown", handleGlobalKeyDown);
        };
    }, []);

    useEffect(() => {
        initAppHabitDB(appHabitDB, setAppHabitDB, dbList, setDbList);
    }, [appHabitDB]);

    return <>
        <div id="mainDiv" data-tauri-drag-region>
            <div style={{width: "100%", height: "51.5px", margin_bottom: "5px"}}>
                <div
                    style={{
                        width: "100%",
                        height: "100%",
                        display: "flex",
                        justifyContent: "colum",
                        alignItems: "center",
                    }}
                >
                    {!component ? <div/> : component}
                    {!pistol ? (
                        <div/>
                    ) : (
                        <div className="pistol" title={pistol}
                             onDoubleClick={() => setPistol("")}>
                            {/* 拖入的是 Windows 反斜杠路径，两种分隔符都要切，否则会显示整条路径 */}
                            <span className="pistolText">{pistol.split(/[\\/]/).pop()}</span>
                            <span className="pistolRemove" role="button" aria-label="移除文件"
                                  onClick={() => {
                                      setPistol("");
                                      inputBox.current?.focus();
                                  }}>×</span>
                        </div>
                    )}
                    <input
                        ref={inputBox}
                        type="text"
                        id="mainInput"
                        placeholder={activePluginWorkflow?.workflow.skipEmptyInput ? "输入文本后自动执行，Esc 返回" : ""}
                        autoComplete="off"
                        autoCorrect="off"
                        spellCheck="false"
                        autoFocus
                        tabIndex={componentInfo?.type === "panel" ? -1 : 0}
                        onBeforeInput={(event) => {
                            if (componentInfoRef.current?.type === "panel") event.preventDefault();
                        }}
                        onChange={(event) => {
                            if (!isComposing.status) {
                                searchRequestId.current += 1;
                                if (activePluginWorkflow) {
                                    setKeywordComponent([]);
                                    setSelectedIndex(-1);
                                }
                                setInputValue(event.target.value);
                            }
                        }}
                        onKeyDown={handleKeyDown}
                        onKeyUp={(event) => {
                            setFnDown(event.altKey || event.metaKey);
                        }}
                        onCompositionStart={() => {
                            searchRequestId.current += 1;
                            if (activePluginWorkflow) {
                                setKeywordComponent([]);
                                setSelectedIndex(-1);
                            }
                            setIsComposing({status: true, ppos: 0});
                        }}
                        onCompositionEnd={(event) => {
                            setIsComposing({status: false, ppos: 1});
                            setInputValue(event.target.value);
                        }}
                    />
                </div>
                {keywordComponent.length > 0 ? (
                    <Suspense fallback={loadingResult}>
                        <TemplateComponent
                            {...{
                                components: keywordComponent,
                                selectedKey: selectedIndex,
                                setSelectedKey: setSelectedIndex,
                                confirmSelected: confirmComponentSelected,
                                onResultContextMenu: showResultContextMenu,
                                fnDown,
                                onFirstVisibleChange: handleFirstVisibleResultChange,
                            }}
                        />
                    </Suspense>
                ) : null}
                {resultMenu && <ResultContextMenu menu={resultMenu}
                    onClose={() => setResultMenu(null)} onAction={runResultMenuAction} />}
                <ErrorBoundary key={`${componentInfo?.data || componentInfo?.pluginManifest?.id || "panel"}:${componentInfo?.translationRequestId || ""}`}
                               onReset={() => {
                                   initStatus();
                                   inputBox.current?.focus();
                               }}>
                  <Suspense fallback={loadingResult}>
                    {componentInfo?.type === "panel" && componentInfo.pluginManifest ? (
                        <PluginView
                            manifest={componentInfo.pluginManifest}
                            input={componentInfo.input || ""}
                            onClose={() => {
                                initStatus();
                                inputBox.current?.focus();
                            }}
                        />
                    ) : componentInfo ? (
                        <SubpageComponent component={componentInfo} keyDown={keyDown}
                                      pluginLibraryProps={componentInfo.data === "showComponent" ? {
                                          panelDropHandlerRef,
                                          plugins: pluginList,
                                          pluginStatus,
                                          loading: pluginsLoading,
                                          error: pluginsError,
                                          onRefresh: refreshPlugins,
                                          onToggle: togglePlugin,
                                          onClose: () => {
                                              initStatus();
                                              inputBox.current?.focus();
                                          },
                                          pluginConfigId: componentInfo.pluginConfigId,
                                      } : ["clipboardComponent", "todoComponent", "hostsComponent", "translationComponent"].includes(componentInfo.data) ? {
                                          initialText: componentInfo.data === "translationComponent" ? componentInfo.initialText : undefined,
                                          autoTranslate: componentInfo.data === "translationComponent" ? componentInfo.autoTranslate : false,
                                          translationRequestId: componentInfo.data === "translationComponent" ? componentInfo.translationRequestId : undefined,
                                          screenshotResult: componentInfo.data === "translationComponent" ? screenshotResult : undefined,
                                          onScreenshotClose: componentInfo.data === "translationComponent" ? closeScreenshot : undefined,
                                          onScreenshotRetry: componentInfo.data === "translationComponent" ? retryScreenshot : undefined,
                                          onOpenTranslation: componentInfo.data === "translationComponent" ? openTranslationPage : undefined,
                                          onClose: () => {
                                              initStatus();
                                              inputBox.current?.focus();
                                          },
                                      } : undefined}
                        />
                    ) : null}
                  </Suspense>
                </ErrorBoundary>
            </div>
        </div>
        {screenshotCapture && !screenshotResult && <ScreenshotOverlay capture={screenshotCapture} result={null}
                                                   onCancel={closeScreenshot} onSelected={finishScreenshotSelection}
                                                   onRetry={retryScreenshot} onReady={focusScreenshotWindow}/>}
    </>;
};

export default App;
