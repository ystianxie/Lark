import React from "react";
import {LogicalSize} from "@tauri-apps/api/dpi";
import {getCurrentWindow} from "@tauri-apps/api/window";
import {invoke} from "@tauri-apps/api/core";
import {IndexDBCache} from "./indexedDB.jsx";
import {evaluate} from "mathjs";
import fileImg from "./assets/file.svg";
import calcImg from "./assets/calc.svg";
import settingImg from "./assets/setting.svg";
import clipboardImg from "./assets/clipboard.svg";
import componentImg from "./assets/component.svg";
import todoImg from "./assets/todo.svg";
import weeklyReportImg from "./assets/weekly-report.svg";
import alarmImg from "./assets/alarm.svg";
import memoImg from "./assets/memo.svg";
import hostsImg from "./assets/component.svg";
import rebuildImg from "./assets/rebuild.svg";
import googleImg from "./assets/Google.svg";
import baiduImg from "./assets/baidu.svg";
import bingImg from "./assets/bing.svg";
import bilibiliImg from "./assets/bilibili.svg";
import taobaoImg from "./assets/taobao.svg";
import jdImg from "./assets/jd.svg";
import fyImg from "./assets/翻译.svg";

const appWindow = getCurrentWindow();
let lastWindowSize = "";

export function webSearchComponent(inputValue) {
    return [
        {title: `谷歌："${inputValue}"`, icon: <img src={googleImg} style={{width: "100%"}}/>, data: `https://www.google.com/search?q=${inputValue}`, type: "url"},
        {title: `百度："${inputValue}"`, icon: <img src={baiduImg} style={{width: "100%"}}/>, data: `https://www.baidu.com/s?wd=${inputValue}`, type: "url"},
        {title: `必应："${inputValue}"`, icon: <img src={bingImg} style={{width: "100%"}}/>, data: `https://cn.bing.com/search?q=${inputValue}`, type: "url"},
        {title: `哔哩哔哩："${inputValue}"`, icon: <img src={bilibiliImg} style={{width: "100%"}}/>, data: `https://search.bilibili.com/all?keyword=${inputValue}`, type: "url"},
        {title: `淘宝:"${inputValue}"`, icon: <img src={taobaoImg} style={{width: "100%"}}/>, data: `https://s.taobao.com/search?q=${inputValue}`, type: "url"},
        {title: `京东:"${inputValue}"`, icon: <img src={jdImg} style={{width: "100%"}}/>, data: `https://search.jd.com/Search?keyword=${inputValue}`, type: "url"},
    ];
}

export const pluginsComponent = {
    hostsComponent: {icon: <img src={hostsImg} alt="hosts" className="activateComponent" data-tauri-drag-region/>, title: "Hosts", desc: "", keywords: ["hosts", "host", "域名解析", "hosts编辑"], type: "panel", data: "hostsComponent"},
    searchFileComponent: {icon: <img src={fileImg} alt="file" className="activateComponent" data-tauri-drag-region/>, title: "文件搜索", desc: "", keywords: ["文件", "搜索", "file", "search", "wjss"], type: "input-panel"},
    showPluginComponent: {icon: <img src={componentImg} alt="components" className="activateComponent" data-tauri-drag-region/>, title: "组件库", desc: "", keywords: ["组件", "插件", "component", "plugin", "zjk"], type: "panel", data: "showComponent"},
    settingPluginComponent: {icon: <img src={settingImg} alt="setting" className="activateComponent" data-tauri-drag-region/>, title: "应用设置", desc: "", keywords: ["设置", "配置", "setting", "settings", "yysz", "appsetting"], type: "panel", data: "settingComponent"},
    clipboardPluginComponent: {icon: <img src={clipboardImg} alt="clipboard" className="activateComponent" data-tauri-drag-region/>, title: "剪贴板", desc: "", keywords: ["剪贴板", "clipboard", "jtb"], type: "panel", data: "clipboardComponent"},
    translationPluginComponent: {icon: <img src={fyImg} alt="翻译" className="activateComponent" data-tauri-drag-region/>, title: "翻译", desc: "", keywords: ["翻译", "translate", "fy"], type: "panel", data: "translationComponent"},
    todoComponent: {icon: <img src={todoImg} alt="待办" className="activateComponent" data-tauri-drag-region/>, title: "待办事项", desc: "", keywords: ["待办", "任务", "todo", "task", "dbsx"], type: "panel", data: "todoComponent"},
    weeklyReportComponent: {icon: <img src={weeklyReportImg} alt="周报" className="activateComponent" data-tauri-drag-region/>, title: "周报", desc: "", keywords: ["周报", "weekly", "report", "zb"], type: "panel", data: "weeklyReport"},
    alarmComponent: {icon: <img src={alarmImg} alt="闹钟" className="activateComponent" data-tauri-drag-region/>, title: "闹钟", desc: "", keywords: ["闹钟", "提醒", "alarm", "reminder", "nz"], type: "panel", data: "alarm", emptyPanel: true},
    memoComponent: {icon: <img src={memoImg} alt="备忘录" className="activateComponent" data-tauri-drag-region/>, title: "备忘录", desc: "", keywords: ["备忘录", "笔记", "memo", "note", "bwl"], type: "panel", data: "memo"},
    FileIndexComponent: {icon: <img src={rebuildImg} alt="index" className="activateComponent" data-tauri-drag-region/>, title: "重建文件索引", desc: "", keywords: ["重建文件索引", "文件索引", "reindex", "rebuild file index"], type: "action", action: "rebuildFileIndex"},
    AppIndexComponent: {icon: <img src={rebuildImg} alt="index" className="activateComponent" data-tauri-drag-region/>, title: "重建应用索引", desc: "", keywords: ["重建应用索引", "应用索引", "reapp", "rebuild app index"], type: "action", action: "rebuildAppIndex"},
    EnvironmentVariablesComponent: {icon: <img src={settingImg} alt="environment variables" className="activateComponent" data-tauri-drag-region/>, title: "环境变量", desc: "", keywords: ["环境变量", "系统变量", "用户变量", "env", "environment variables"], type: "action", action: "openEnvironmentVariables"},
};

export const calcComponent = (result, input) => ({
    title: result || "计算器",
    type: "result",
    icon: <img src={calcImg}/>,
    data: result || "0",
    desc: input.replace(/\n/g, ""),
});

export function calculateExpression(expression) {
    try {
        const result = evaluate(expression);
        return Number.isFinite(Number(result)) ? result : false;
    } catch {
        return false;
    }
}

export async function modifyWindowSize(size) {
    document.getElementById("mainDiv")?.setAttribute("data-window-mode", String(size));
    if (size === "workspace") {
        size = new LogicalSize(980, 820);
        document.getElementById("mainDiv").style.height = `${size.height * 0.97}px`;
    } else if (size === "expanded") {
        size = new LogicalSize(718, 600);
        document.getElementById("mainDiv").style.height = `${size.height * 0.97}px`;
    } else if (size === "compact") {
        size = new LogicalSize(718, 71);
        document.getElementById("mainDiv").style.height = `${size.height * 0.74}px`;
    } else {
        size = Math.max(1, Math.min(9, size));
        const amend = [0, 5, 7, 8, 8, 8.5, 8.5, 9, 9];
        document.getElementById("mainDiv").style.height = `${(1 + size) * 50}px`;
        size = new LogicalSize(718, 78 + size * (40 + amend[size - 1]));
    }
    const windowSize = `${size.width}x${size.height}`;
    if (windowSize === lastWindowSize) return;
    lastWindowSize = windowSize;
    try {
        await appWindow.setSize(size);
    } catch (error) {
        if (lastWindowSize === windowSize) lastWindowSize = "";
        console.error("Failed to resize window:", error);
    }
}

export async function getWindowPosition() {
    const factor = await appWindow.scaleFactor();
    const position = await appWindow.innerPosition();
    const logical = position.toLogical(factor);
    return {x: logical.x, y: logical.y};
}

export async function loadCustomComponent() {
    const records = await invoke("load_plugins", {});
    return Object.fromEntries((records || []).map((record) => {
        const manifest = record.manifest || {};
        const validWorkflows = Array.isArray(manifest.workflows) && manifest.workflows.every(workflow =>
            workflow && typeof workflow.id === "string" && Array.isArray(workflow.keywords) &&
            workflow.keywords.every(keyword => typeof keyword === "string")
        );
        const error = record.error || (typeof manifest.id !== "string" || !manifest.id ||
        typeof manifest.name !== "string" || !manifest.name || !validWorkflows
            ? "Manifest 缺少 id、name 或有效的 workflows，请按插件开发规范检查。" : null);
        return [record.id, {
            ...manifest,
            name: typeof manifest.name === "string" ? manifest.name : record.id,
            description: typeof manifest.description === "string" ? manifest.description : "",
            version: typeof manifest.version === "string" ? manifest.version : "",
            __root: record.root, __pluginId: record.id, __error: error, __editable: record.editable === true,
        }];
    }));
}

const appHabitParams = {
    dbName: "lark",
    cacheTableName: "appHabit",
    keyPath: "keyword",
    indexs: [
        {name: "keyword", unique: true},
        {name: "habitData", unique: false},
    ],
};

export function initAppHabitDB(appHabitDB, setAppHabitDB, dbList, setDbList) {
    if (appHabitDB && !appHabitDB._db) {
        const tables = Array.isArray(dbList) ? dbList : [];
        const version = tables.includes(appHabitDB._cacheTableName) ? tables.length : tables.length + 1;
        appHabitDB.initDB(version).then((event) => {
            if (event.type === "upgradeneeded") setDbList(Object.values(event.target.result.objectStoreNames));
        }).catch((error) => console.error("appHabit 数据库初始化失败", error));
    } else if (!appHabitDB) {
        setAppHabitDB(new IndexDBCache(appHabitParams));
    }
}
