// ==UserScript==
// @name         B站一键批量拉黑净化助手 (纯净云订阅版)
// @namespace    http://tampermonkey.net/
// @version      5.2
// @description  去除臃肿内置列表，全量改为远程订阅 URL 驱动；保留毫秒级极限并发调节、安全全量导出与清空释放功能。
// @author       You
// @match        https://www.bilibili.com/*
// @icon         https://www.bilibili.com/favicon.ico
// @grant        GM_xmlhttpRequest
// @connect      *
// ==/UserScript==

// ============================================================================
// 1. 默认云端订阅链接配置区 (支持 .json / .txt / 任何分行纯数字页面)
// ============================================================================
const DEFAULT_REMOTE_URL = "https://raw.githubusercontent.com/wangmw3617/bili-batch-blacker/refs/heads/main/blacklist.json"; // 👈 请在此处替换为你常用的默认订阅链接
// ============================================================================


(function() {
    'use strict';

    // 🛡️ 提取原生凭证
    function getCsrfToken() {
        const allCookies = document.cookie;
        if (!allCookies) {
            alert("严重错误：无法读取 Cookie！");
            return null;
        }
        const match = allCookies.match(/(?:^|;)\s*bili_jct=([^;]*)/);
        if (match && match[1]) return decodeURIComponent(match[1]);
        alert("鉴权失败：未找到 bili_jct 字段！请重新登录。");
        return null;
    }

    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

    // 🛡️ 关系操作底层跨域引擎
    function relationModify(uid, act, csrf) {
        return new Promise((resolve, reject) => {
            const url = 'https://api.bilibili.com/x/relation/modify';
            const params = new URLSearchParams();
            params.append('fid', String(uid).trim());
            params.append('act', String(act));
            params.append('csrf', csrf);

            GM_xmlhttpRequest({
                method: "POST",
                url: url,
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Accept': 'application/json, text/plain, */*',
                    'Referer': 'https://www.bilibili.com/'
                },
                data: params.toString(),
                timeout: 5000,
                onload: function(res) {
                    if (res.status === 200) {
                        const text = res.responseText.trim();
                        if (text.startsWith("<!DOCTYPE") || text.startsWith("<html")) {
                            reject(new Error("触发 WAF 云网关拦截 (发包过快)"));
                        } else {
                            try { resolve(JSON.parse(text)); }
                            catch(e) { reject(new Error("返回数据解析异常")); }
                        }
                    } else {
                        reject(new Error(`HTTP 拒绝码: ${res.status}`));
                    }
                },
                ontimeout: function() { reject(new Error('请求超时')); },
                onerror: function() { reject(new Error('网络连接失败')); }
            });
        });
    }

    // 📦 自动抓取历史全量黑名单 (官方 blacks 接口)
    function fetchEntireBlacklist(logCallback) {
        return new Promise(async (resolve) => {
            let pn = 1;
            const ps = 50;
            const result = [];

            while (true) {
                const url = `https://api.bilibili.com/x/relation/blacks?pn=${pn}&ps=${ps}`;
                try {
                    const data = await new Promise((reqResolve, reqReject) => {
                        GM_xmlhttpRequest({
                            method: "GET", url: url,
                            headers: { "Accept": "application/json", "Referer": "https://www.bilibili.com/" },
                            timeout: 6000,
                            onload: function(res) {
                                if (res.status === 200) {
                                    const text = res.responseText.trim();
                                    if (text.startsWith("<!DOCTYPE") || text.startsWith("<html")) {
                                        reqReject(new Error("读取接口被风控拦截"));
                                    } else {
                                        try { reqResolve(JSON.parse(text)); }
                                        catch(e) { reqReject(new Error("JSON 解析错误")); }
                                    }
                                } else reqReject(new Error(`状态拒绝码: ${res.status}`));
                            },
                            ontimeout: () => reqReject(new Error("超时")),
                            onerror: () => reqReject(new Error("断开"))
                        });
                    });

                    if (data.code !== 0) { logCallback(`❌ 读取第 ${pn} 页失败: ${data.message}`, 'red'); break; }

                    const list = data.data.list || [];
                    if (list.length === 0) break;

                    list.forEach(item => {
                        result.push({
                            uid: String(item.mid), name: item.uname || "",
                            sign: item.sign || "", reason: "历史导出"
                        });
                    });

                    logCallback(`📁 扫描小黑屋... 已提取 ${result.length} 人`, '#00a1d6');
                    if (list.length < ps) break;

                    pn++;
                    await sleep(200); // 极短分页读取缓冲
                } catch (err) {
                    logCallback(`❌ 扫描中断: ${err.message}`, 'red'); break;
                }
            }
            resolve(result);
        });
    }

    // 📦 多源外部列表智能提取清洗引擎
    function parseContent(content, sourceName = "云端订阅") {
        let parsedList = [];
        const trimmed = content.trim();

        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
            try {
                const arr = JSON.parse(trimmed);
                if (Array.isArray(arr)) {
                    return arr.map(item => ({
                        uid: String(item.uid || item.mid || "").trim(),
                        name: item.name || item.uname || sourceName,
                        sign: item.sign || item.intro || "", reason: item.reason || sourceName
                    })).filter(item => item.uid !== "" && /^\d+$/.test(item.uid));
                }
            } catch(e){}
        }

        const lines = trimmed.split(/\r?\n/);
        lines.forEach(line => {
            const match = line.match(/space\.bilibili\.com\/(\d+)/);
            let uid = match && match[1] ? match[1] : ( /^\d+$/.test(line.trim()) ? line.trim() : "" );
            if (uid) parsedList.push({ uid: uid, name: sourceName, sign: "", reason: "文本提取" });
        });
        return parsedList;
    }

    // ================= 2. 构建前端 UI 面板 =================
    function initUI() {
        const panel = document.createElement('div');
        panel.id = 'bili-batch-blocker-panel';
        panel.innerHTML = `
            <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #eee; padding-bottom: 8px; margin-bottom: 8px;">
                <span style="font-weight: bold; font-size: 15px; color: #fb7299;">🛡️ 净化助手 v5.2 (云订阅版)</span>
                <span id="close-blocker-btn" style="cursor: pointer; color: #999; font-size: 16px;">&times;</span>
            </div>

            <div style="display: flex; border-bottom: 1px solid #ddd; margin-bottom: 12px; cursor: pointer; font-size: 13px;">
                <div id="tab-block" style="flex: 1; text-align: center; padding: 6px; font-weight: bold; color: #fb7299; border-bottom: 2px solid #fb7299;">批量拉黑</div>
                <div id="tab-manage" style="flex: 1; text-align: center; padding: 6px; font-weight: bold; color: #666; border-bottom: 2px solid transparent;">黑名单管理</div>
            </div>

            <div style="background: #fff0f6; padding: 6px 8px; border-radius: 4px; margin-bottom: 10px; border: 1px solid #ffadd2;">
                <div style="font-size: 12px; color: #cf1322; font-weight: bold; margin-bottom: 4px;">⚡ 发包间隔 (毫秒，0为极限并发)：</div>
                <input type="number" id="input-delay" value="100" min="0" step="50" style="font-size: 12px; width: 100%; padding: 4px; border: 1px solid #ffa39e; border-radius: 4px; box-sizing: border-box; font-weight: bold; color: #cf1322;" />
            </div>

            <div id="panel-block">
                <button id="btn-default-block" style="width: 100%; background: #fb7299; color: #fff; border: none; padding: 8px; border-radius: 6px; cursor: pointer; font-weight: bold; margin-bottom: 10px;">
                    📥 极速拉取并净化【默认订阅】
                </button>
                <div style="font-size: 12px; color: #666; margin-bottom: 4px;">🌐 临时覆盖拉取链接 (.txt/.json)：</div>
                <div style="display: flex; gap: 4px; margin-bottom: 10px;">
                    <input type="text" id="input-remote-url" placeholder="https://..." style="font-size: 12px; flex: 1; padding: 4px; border: 1px solid #ccc; border-radius: 4px;" />
                    <button id="btn-remote-block" style="background: #00a1d6; color: #fff; border: none; padding: 4px 10px; border-radius: 4px; cursor: pointer; font-size: 12px;">提取</button>
                </div>
                <div style="font-size: 12px; color: #666; margin-bottom: 4px;">📁 上传本地文件拉黑：</div>
                <input type="file" id="input-custom-file" accept=".json,.txt,.csv" style="font-size: 12px; width: 100%;" />
            </div>

            <div id="panel-manage" style="display: none;">
                <button id="btn-export" style="width: 100%; background: #00a1d6; color: #fff; border: none; padding: 8px; border-radius: 6px; cursor: pointer; font-weight: bold; margin-bottom: 16px;">
                    📥 极速导出完整黑名单 (JSON)
                </button>
                <hr style="border: none; border-top: 1px dashed #fcd3d3; margin: 10px 0;" />
                <button id="btn-unblock-all" style="width: 100%; background: #d32f2f; color: #fff; border: none; padding: 8px; border-radius: 6px; cursor: pointer; font-weight: bold;">
                    🚨 极限并发全部清空释放
                </button>
            </div>

            <div id="blocker-logs" style="margin-top: 10px; max-height: 130px; overflow-y: auto; font-family: monospace; font-size: 12px; background: #f4f5f7; padding: 8px; border-radius: 4px; color: #333; line-height: 1.3;">
                [系统] 纯净云端订阅架构载入完毕。
            </div>
        `;

        Object.assign(panel.style, {
            position: 'fixed', bottom: '30px', right: '30px', width: '300px',
            background: '#fff', boxShadow: '0 4px 20px rgba(0,0,0,0.15)',
            borderRadius: '10px', padding: '16px', zIndex: '999999', boxSizing: 'border-box'
        });
        document.body.appendChild(panel);

        const logBox = panel.querySelector('#blocker-logs');
        function addLog(text, color = '#333') {
            const line = document.createElement('div');
            line.style.color = color; line.innerText = text;
            logBox.appendChild(line); logBox.scrollTop = logBox.scrollHeight;
        }
        panel.querySelector('#close-blocker-btn').onclick = () => panel.remove();

        const tabBlock = panel.querySelector('#tab-block');
        const tabManage = panel.querySelector('#tab-manage');
        const panelBlock = panel.querySelector('#panel-block');
        const panelManage = panel.querySelector('#panel-manage');

        tabBlock.onclick = () => {
            tabBlock.style.color = '#fb7299'; tabBlock.style.borderBottom = '2px solid #fb7299';
            tabManage.style.color = '#666'; tabManage.style.borderBottom = '2px solid transparent';
            panelBlock.style.display = 'block'; panelManage.style.display = 'none';
        };
        tabManage.onclick = () => {
            tabManage.style.color = '#fb7299'; tabManage.style.borderBottom = '2px solid #fb7299';
            tabBlock.style.color = '#666'; tabBlock.style.borderBottom = '2px solid transparent';
            panelBlock.style.display = 'none'; panelManage.style.display = 'block';
        };

        // 🚀 终极极速调度序列
        async function processBatch(rawList, actCode, actionLabel) {
            const csrf = getCsrfToken();
            if (!csrf) { addLog('❌ 凭证读取失败！', 'red'); return; }

            const uniqueMap = new Map();
            rawList.forEach(item => { if (item && item.uid) uniqueMap.set(String(item.uid).trim(), item); });
            const targetList = Array.from(uniqueMap.values());

            if (targetList.length === 0) {
                addLog('⚠ 未捕获到有效目标。', 'orange');
                return;
            }

            const delayInput = panel.querySelector('#input-delay');
            const customDelay = delayInput ? Math.max(0, parseInt(delayInput.value) || 0) : 100;

            const btns = panel.querySelectorAll('button, input');
            btns.forEach(b => b.disabled = true);

            addLog(`🚀 启动！处理目标 ${targetList.length} 人，缓冲 ${customDelay}ms`, '#cf1322');

            for (let i = 0; i < targetList.length; i++) {
                const item = targetList[i];
                const displayName = item.name || `UID:${item.uid}`;

                try {
                    const res = await relationModify(item.uid, actCode, csrf);
                    if (res.code === 0) {
                        addLog(`⚡ (${i+1}/${targetList.length}) [成功] ${displayName}`, 'green');
                    } else {
                        addLog(`⚠ (${i+1}/${targetList.length}) [失败] ${res.message}`, 'orange');
                    }
                } catch (e) {
                    addLog(`❌ (${i+1}/${targetList.length}) [拦截] ${e.message}`, 'red');
                }

                if (i < targetList.length - 1 && customDelay > 0) {
                    await sleep(customDelay);
                }
            }
            addLog(`🎉 当前全量队列执行完毕！`, '#cf1322');
            btns.forEach(b => b.disabled = false);
        }

        // 📦 高度封装统一云端拉取引擎 (供默认链接和临时链接共用)
        function fetchAndProcessRemote(url, label) {
            if (!url || !url.startsWith('http')) {
                addLog(`❌ 链接无效，请先在顶端配置默认订阅地址`, 'red');
                return;
            }
            addLog(`正在连接云端拉取数据 (${label})...`, '#00a1d6');
            GM_xmlhttpRequest({
                method: "GET", url: url,
                onload: res => {
                    if (res.status === 200) {
                        const parsed = parseContent(res.responseText, label);
                        addLog(`✔ 云端同步成功，捕获有效目标 ${parsed.length} 人`, 'green');
                        processBatch(parsed, 5, "拉黑");
                    } else {
                        addLog(`❌ 云端拉取失败，状态码拒收: ${res.status}`, 'red');
                    }
                },
                onerror: () => addLog('❌ 跨域网络握手失败，请检查链接有效性', 'red')
            });
        }

        // --- 事件绑定区 ---
        // 核心变更：点击直接触发拉取顶部默认的 URL
        panel.querySelector('#btn-default-block').onclick = () => {
            fetchAndProcessRemote(DEFAULT_REMOTE_URL, "默认云订阅");
        };

        panel.querySelector('#btn-remote-block').onclick = () => {
            const url = panel.querySelector('#input-remote-url').value.trim();
            fetchAndProcessRemote(url, "临时订阅覆盖");
        };

        panel.querySelector('#input-custom-file').onchange = (e) => {
            const file = e.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = event => {
                processBatch(parseContent(event.target.result, file.name), 5, "拉黑");
                e.target.value = '';
            };
            reader.readAsText(file);
        };

        panel.querySelector('#btn-export').onclick = async () => {
            const btns = panel.querySelectorAll('button, input');
            btns.forEach(b => b.disabled = true);
            addLog("极速提取全量历史中...", "blue");

            const list = await fetchEntireBlacklist(addLog);
            if (list.length > 0) {
                const blob = new Blob([JSON.stringify(list, null, 2)], { type: "application/json" });
                const a = document.createElement("a");
                a.href = URL.createObjectURL(blob);
                a.download = `Bilibili极速黑名单导出_${list.length}人.json`;
                a.click();
                addLog(`🎉 成功极速导出 ${list.length} 人存档！`, "green");
            }
            btns.forEach(b => b.disabled = false);
        };

        panel.querySelector('#btn-unblock-all').onclick = async () => {
            if (!confirm("🚨 极限并发清空极其容易触发网关封锁，确定继续吗？")) return;
            const btns = panel.querySelectorAll('button, input');
            btns.forEach(b => b.disabled = true);
            addLog("扫描锁定全量小黑屋中...", "blue");

            const list = await fetchEntireBlacklist(addLog);
            if (list.length === 0) {
                addLog("小黑屋为空。", "orange");
                btns.forEach(b => b.disabled = false);
                return;
            }
            btns.forEach(b => b.disabled = false);
            await processBatch(list, 6, "取消拉黑");
        };
    }

    window.addEventListener('load', () => setTimeout(initUI, 1000));

})();
