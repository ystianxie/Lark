import React, {useCallback, useEffect, useRef, useState} from "react";
import throttle from "lodash/throttle.js";
import {debounce} from "lodash/function.js";
import {invoke, convertFileSrc} from '@tauri-apps/api/core';
import {isMacOs} from 'react-device-detect';
import {action_readFile} from "./baseComponent.jsx"
import {getAppLocationPath} from "./utils/appLocation";
import ReactDOM from 'react-dom';

function getResultKind(component) {
    if (component.type !== "file") return component.type === "app" ? "app" : "utility";
    const extension = String(component.file_type || component.title?.split(".").pop() || "").toLowerCase().replace(/^\./, "");
    if (extension === "folder") return "folder";
    if (/^(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/.test(extension)) return "image";
    if (/^(js|jsx|ts|tsx|json|html|css|scss|py|rs|c|cpp|h|java|vue|toml|yaml|yml)$/.test(extension)) return "code";
    return "file";
}

function compactResultPath(path) {
    if (!path || path.length <= 68) return path;
    const separator = path.includes("\\") ? "\\" : "/";
    const parts = path.split(separator);
    if (parts.length <= 3) return path;
    // 保留盘符（或 UNC 主机）与末尾目录，完整路径仍通过 title 查看。
    const prefix = path.startsWith("\\\\") ? parts.slice(0, 4) : parts.slice(0, 1);
    if (parts.length <= prefix.length + 2) return path;
    return [...prefix, "…", ...parts.slice(-2)].join(separator);
}

function TemplateComponent({
                               components,
                               selectedKey,
                               setSelectedKey,
                               confirmSelected,
                               onResultContextMenu,
                               fnDown,
                               onFirstVisibleChange
                           }) {
    const scrollContainerRef = useRef(null);
    const [firstVisibleIndex, setFirstVisibleIndex] = useState(0);
    const handleMouseEnter = (e, index) => {
        if (isMacOs) {
            if (e.movementX !== 0 || e.movementY !== 0) {
                setSelectedKey(index);
            }
        } else {
            setSelectedKey(index);
        }
    };

    const displayDesc = (component, selected) => {
        if (fnDown && selected && (component.type === "file"
            || (component.type === "app" && getAppLocationPath(component)))) {
            return "打开所在文件夹";
        } else {
            const description = component.desc?.replace(/\n/g, " ");
            return component.type === "file" ? compactResultPath(description) : description;
        }
    };
    let size = components.length > 9 ? 9 : components.length;

    useEffect(() => {
        if (components.length === 0) {
            return
        }

        //  更改当前选择项时 将其滚动到可视区域
        function visualItem() {
            const scrollContainer = scrollContainerRef?.current;
            const selectedItem = scrollContainer?.querySelector(`[data-index="${selectedKey}"]`);
            if (selectedItem) {
                selectedItem.scrollIntoView({
                    behavior: 'smooth',
                    block: 'nearest'
                });
            }
        }

        visualItem()

        // 防止因快速切换导致行元素对齐出现偏移
        function standardizedDisplay() {
            let index = get_first_item()
            let item = scrollContainerRef.current?.querySelector(`[data-index="${index}"]`)
            if (item) {
                const containerTop = scrollContainerRef.current.getBoundingClientRect().top
                const offset = item.getBoundingClientRect().top - containerTop
                if (Math.abs(offset) < 0.5) return
                scrollContainerRef.current.scrollTop += offset
                visualItem()
            }
        }

        const debouncedStandardizedDisplay = debounce(standardizedDisplay, 100)
        debouncedStandardizedDisplay()
        return () => {
            debouncedStandardizedDisplay.cancel()
        }
    }, [selectedKey])

    const closeDefault = useCallback(throttle((deltaY) => {
            // 滚动事件限制触发频率，并固定滚动距离
            const scrollContainer = scrollContainerRef.current;
            if (deltaY > 5) {
                scrollContainer.scrollTop += 50;
            } else if (deltaY < -5) {
                scrollContainer.scrollTop += -50;
            }
        }, 100)
        , [])

    const handleScroll = useCallback((e) => {
        // 滚动事件处理，禁用原有滚动行为，并触发自定义滚动逻辑
        e.preventDefault();
        e.stopPropagation();
        closeDefault(e.deltaY)
    }, [closeDefault])
    useEffect(() => {
        window.ReactDOM = ReactDOM;
        const scrollContainer = scrollContainerRef.current;
        if (components && scrollContainer) {
            scrollContainer.addEventListener('wheel', handleScroll, {passive: false});
        }
        return () => {
            if (scrollContainer) {
                scrollContainer.removeEventListener('wheel', handleScroll);
            }
        };
    }, [components])

    function get_first_item() {
        const scrollContainer = scrollContainerRef.current
        if (!scrollContainer) return 0
        const list_items = scrollContainer.getElementsByClassName("templateComponent")
        const containerRect = scrollContainer.getBoundingClientRect()
        for (let i = 0; i < list_items.length; i++) {
            const itemRect = list_items[i].getBoundingClientRect()
            if (itemRect.bottom > containerRect.top + 0.5 && itemRect.top < containerRect.bottom) return i
        }
        return Math.max(0, list_items.length - 1)
    }

    useEffect(() => {
        const scrollContainer = scrollContainerRef.current
        if (!scrollContainer) return

        const syncViewport = () => {
            const firstVisible = get_first_item()
            onFirstVisibleChange?.(firstVisible)
            setFirstVisibleIndex(firstVisible)
        }

        syncViewport()
        scrollContainer.addEventListener("scroll", syncViewport, {passive: true})
        return () => scrollContainer.removeEventListener("scroll", syncViewport)
    }, [components, selectedKey, onFirstVisibleChange])

    const showHotkeys = (index) => {
        // 快捷键提示文本
        if (index === selectedKey) {
            return "⏎"
        }
        const number = index - firstVisibleIndex + 1;
        if (number >= 1 && number <= 9) {
            return (isMacOs ? "⌘" : "Alt+") + number;
        }
        return ""
    }

    return (
        <div className="searchResults">
            {
                size !== 0 ? <>
                    <div id="scrollableDiv" className="searchResults-list"
                         ref={scrollContainerRef}
                    >
                        {
                            components.map((component, index) => (
                                <div className={`templateComponent search-result--${getResultKind(component)} ${selectedKey === index ? 'activate' : ''}`}
                                     key={index}
                                     data-index={index}
                                     onMouseEnter={(event) => handleMouseEnter(event, index)}
                                     onClick={() => confirmSelected(index)}
                                     onContextMenu={(event) => onResultContextMenu?.(event, index)}
                                >
                                    {
                                        typeof (component.icon) == "string" ?
                                            <div className="templateBaseIcon">
                                                {component.icon.slice(0, 3)}
                                            </div> :
                                            <div className='templateImgIcon'>
                                                {component.icon}
                                            </div>
                                    }
                                    <div className="templateContent">
                                        <div className="templateTitle" title={component.title}>
                                            {component.title}
                                        </div>
                                        <div className="templateDesc" title={component.desc}>
                                            {displayDesc(component, selectedKey === index)}
                                        </div>
                                    </div>
                                    <span className="templateHint">{showHotkeys(index)}</span>

                                </div>
                            ))
                        }

                    </div>
                </> : <></>
            }
        </div>
    );
}

function SubpageComponent({component, keyDown, pluginLibraryProps}) {
    const [RenderComponent, setRenderComponent] = useState(false);
    const [appDirectory, setAppDirectory] = useState({});
    const styleHexRef = useRef(null);

    // 文件内容变更热更新
    const hotReplacement = () => {
        action_readFile(component.style).then(value => {
            document.body.querySelectorAll("link").forEach(node => node.remove());
            const link = document.createElement("link");
            link.rel = "stylesheet";
            link.href = convertFileSrc(component.style);
            document.body.appendChild(link);
        });
        // setTimeout(hotReplacement, 500);
    };
    useEffect(() => {
        invoke("get_app_dir", {}).then((result) => {
            setAppDirectory(result)
        })
    }, [])
    useEffect(() => {
        let cancelled = false;
        setRenderComponent(false);
        const loadDynamicComponent = async () => {
            try {
                if (component.data.endsWith("js")) {
                    if (component.data?.startsWith("./") || component.data?.[1] !== ":") {
                        component.data = `${appDirectory['plugins']}/${component.parent}/${component.data}`;
                    }
                    if (component.style?.startsWith("./") || component.style?.[1] !== ":") {
                        component.style = `${appDirectory['plugins']}/${component.parent}/${component.style}`;
                    }

                    document.body.querySelectorAll("script").forEach(node => node.remove());
                    const script = document.createElement("script");
                    document.body.appendChild(script);
                    script.src = convertFileSrc(component.data);
                    if (component.style) {
                        hotReplacement();
                    }
                } else {
                    const module = await import(`./panels/${component.data}.jsx`);
                    if (!cancelled) setRenderComponent(() => module.default);
                }
            } catch (error) {
                console.error("加载 panel 失败", component.data, error);
            }
        }
        if (component?.type === "panel" && component.data && !component.emptyPanel) {
            console.log("更新子页面：", component.data)
            loadDynamicComponent()
        }
        return () => { cancelled = true; };
    }, [component])

    let subpageStyle = {
        backgroundColor: "var(--panel-bg)",
        color: "var(--text-primary)",
        height: "100%",
        borderRadius: "10px",
        borderWidth: "0px",
        overflow: 'hidden'
    }

    return (
        <>
            <div id="subPageFrame"
                 className={component?.type === "panel" ? "panelSubPage" : undefined}
                 style={component?.type === "panel" ? {height: "calc(100vh - 75px)", marginTop: "5px"} : {}}>
                {RenderComponent ?
                    <div style={subpageStyle}><RenderComponent onKeyDown={keyDown} {...pluginLibraryProps}/></div> :
                    <div/>}
            </div>
        </>
    );
}

export {
    TemplateComponent,
    SubpageComponent
};
