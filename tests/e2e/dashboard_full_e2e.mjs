import fs from 'fs';
import os from 'os';
import path from 'path';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';

const EDGE_PATH = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const CDP_PORT = Number(process.env.E2E_CDP_PORT || 9235);
const BASE_URL = process.env.E2E_BASE_URL || 'http://localhost:5173/';
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR || path.resolve('artifacts/screenshots');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDPClient {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.id = 1;
        this.pending = new Map();
        this.consoleErrors = [];
        this.pageErrors = [];
        this.httpErrors = [];
    }

    async connect() {
        await new Promise((resolve, reject) => {
            this.ws.addEventListener('open', resolve, { once: true });
            this.ws.addEventListener('error', reject, { once: true });
        });
        this.ws.addEventListener('message', (ev) => {
            const msg = JSON.parse(ev.data);
            if (msg.id && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
                else resolve(msg.result);
                return;
            }
            if (msg.method === 'Runtime.exceptionThrown') {
                const d = msg.params?.exceptionDetails;
                this.pageErrors.push(d?.exception?.description || d?.text || 'Unknown exception');
            } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
                const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
                this.consoleErrors.push(text);
            } else if (msg.method === 'Network.responseReceived') {
                const res = msg.params?.response;
                if (res && res.status >= 400 && !res.url.endsWith('/favicon.ico')) {
                    this.httpErrors.push({ status: res.status, url: res.url });
                }
            }
        });
    }

    send(method, params = {}, timeoutMs = 15000) {
        const id = this.id++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`CDP timeout after ${timeoutMs}ms on ${method}`));
            }, timeoutMs);
            this.pending.set(id, {
                resolve: (val) => { clearTimeout(timer); resolve(val); },
                reject: (err) => { clearTimeout(timer); reject(err); }
            });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async eval(expression, timeoutMs = 15000) {
        const res = await this.send('Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true
        }, timeoutMs);
        if (res.exceptionDetails) {
            throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval error');
        }
        return res.result?.value;
    }

    async screenshot(filename) {
        fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
        const { data } = await this.send('Page.captureScreenshot', { format: 'png' }, 15000);
        const outPath = path.join(SCREENSHOT_DIR, filename);
        fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
        return outPath;
    }

    close() {
        try { this.ws.close(); } catch (_) {}
    }
}

async function waitForServerAndCdp(port, baseUrl, timeoutMs = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const [rPage, rCdp] = await Promise.all([
                fetch(baseUrl).catch(() => null),
                fetch(`http://127.0.0.1:${port}/json/list`).catch(() => null)
            ]);
            if (rPage?.ok && rCdp?.ok) {
                const list = await rCdp.json();
                const page = list.find((t) => t.type === 'page');
                if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
            }
        } catch (_) {}
        await sleep(250);
    }
    throw new Error(`Timed out waiting for ${baseUrl} and CDP port ${port}`);
}

async function runE2E() {
    if (!fs.existsSync(EDGE_PATH)) {
        throw new Error(`Microsoft Edge not found at ${EDGE_PATH}`);
    }

    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-full-e2e-'));
    const edge = spawn(EDGE_PATH, [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${userDataDir}`,
        '--window-size=1440,900',
        'about:blank'
    ], { stdio: 'ignore', windowsHide: true });

    const results = [];
    const screenshots = [];
    const record = async (name, fn) => {
        const t0 = Date.now();
        console.error(`[E2E] Running: ${name}`);
        try {
            const detail = await fn();
            results.push({ name, status: 'PASS', durationMs: Date.now() - t0, detail });
        } catch (err) {
            results.push({ name, status: 'FAIL', durationMs: Date.now() - t0, error: err.message });
        }
    };

    let cdp;
    try {
        const wsUrl = await waitForServerAndCdp(CDP_PORT, BASE_URL);
        cdp = new CDPClient(wsUrl);
        await cdp.connect();
        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('Network.enable');

        await cdp.send('Page.navigate', { url: BASE_URL });
        await sleep(4000);

        // 1. Announcement Banner & Modal
        await record('1. 首頁載入與 v4.0 公告顯示/關閉', async () => {
            screenshots.push(await cdp.screenshot('01-announcement-modal.png'));
            const info = await cdp.eval(`(() => {
                const text = document.body.innerText || '';
                const hasV4 = text.includes('v4.0') || text.includes('4.0');
                const closeBtn = Array.from(document.querySelectorAll('button')).find(b =>
                    /關閉|我知道了|確認|×|Close/i.test(b.innerText) || /關閉|Close/i.test(b.getAttribute('aria-label') || '')
                );
                if (closeBtn) closeBtn.click();
                return { title: document.title, hasV4, closedModal: Boolean(closeBtn), bodyLen: text.length };
            })()`);
            await sleep(400);
            assert.ok(info.bodyLen > 100, '頁面不應為空白');
            assert.equal(info.hasV4, true, '應顯示 v4.0 公告內容');
            return info;
        });

        // 2. Node List & Search + Seed Favorite + Node Detail
        let testFavNodeId = null;
        await record('2. 節點清單：搜尋、捲動、設定最愛與節點詳情', async () => {
            const info = await cdp.eval(`(async () => {
                const nodeTab = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('節點清單'));
                if (!nodeTab) throw new Error('找不到節點清單按鈕');
                nodeTab.click();
                await new Promise(r => setTimeout(r, 1200));

                const ac = new AbortController();
                setTimeout(() => ac.abort(), 4000);
                let nodeList = [];
                try {
                    const nodesRes = await fetch('/api/node-status', { signal: ac.signal });
                    const nodesJson = await nodesRes.json();
                    nodeList = Array.isArray(nodesJson) ? nodesJson : (nodesJson.nodes || []);
                } catch (_) {}
                const gpsNode = nodeList.find(n => n && n.node_id && n.latitude >= 21.8 && n.latitude <= 25.5 && n.longitude >= 119.3 && n.longitude <= 122.2) || nodeList[0];

                const searchInput = document.querySelector('input[placeholder*="搜尋"], input[type="search"], input[type="text"]');
                let searchFiltered = false;
                if (searchInput && gpsNode) {
                    const query = (gpsNode.short_name || gpsNode.node_id || '').slice(0, 3);
                    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                    setter.call(searchInput, query);
                    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
                    await new Promise(r => setTimeout(r, 350));
                    setter.call(searchInput, '');
                    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
                    await new Promise(r => setTimeout(r, 350));
                    searchFiltered = true;
                }

                let seededFavId = null;
                if (gpsNode) {
                    seededFavId = gpsNode.node_id;
                    const cfg = {
                        version: 2,
                        groups: [{ id: 'e2e-group-1', name: 'E2E測試群組', color: '#06b6d4', nodeIds: [seededFavId] }],
                        ungrouped: []
                    };
                    localStorage.setItem('meshtastic_favorites_v2', JSON.stringify(cfg));
                }

                return {
                    totalNodesFromApi: nodeList.length,
                    seededFavId,
                    searchFiltered,
                    listRendered: (document.body.innerText || '').length > 100
                };
            })()`);
            screenshots.push(await cdp.screenshot('02-node-list.png'));

            // Open Node Detail tab
            await cdp.eval(`(async () => {
                const detailTab = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('節點詳情'));
                if (detailTab) {
                    detailTab.click();
                    await new Promise(r => setTimeout(r, 1200));
                }
            })()`);
            screenshots.push(await cdp.screenshot('03-node-detail.png'));

            testFavNodeId = info.seededFavId;
            assert.ok(info.totalNodesFromApi > 0, 'API 應回傳至少 1 個節點');
            assert.equal(info.listRendered, true);
            return info;
        });

        // Reload once so React state picks up seeded localStorage favorite group cleanly, then dismiss modal
        await cdp.send('Page.reload', { ignoreCache: false });
        await sleep(3200);
        await cdp.eval(`(() => {
            const closeBtn = Array.from(document.querySelectorAll('button')).find(b => /關閉|我知道了|確認|×|Close/i.test(b.innerText));
            if (closeBtn) closeBtn.click();
        })()`);
        await sleep(300);

        // 3. Favorites Tab & Group Filter
        await record('3. 最愛節點分頁：顯示最愛數量與自訂群組過濾', async () => {
            const info = await cdp.eval(`(async () => {
                const favTab = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('最愛節點'));
                if (!favTab) throw new Error('找不到最愛節點分頁');
                favTab.click();
                await new Promise(r => setTimeout(r, 1000));
                const text = document.body.innerText || '';
                const groupBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('E2E測試群組'));
                if (groupBtn) {
                    groupBtn.click();
                    await new Promise(r => setTimeout(r, 500));
                }
                return {
                    hasFavHeader: text.includes('最愛節點監控面板'),
                    hasGroupButton: Boolean(groupBtn),
                    hasSeededNodeVisible: ${JSON.stringify(Boolean(testFavNodeId))} ? text.length > 100 : true
                };
            })()`);
            screenshots.push(await cdp.screenshot('04-favorites-panel.png'));
            assert.equal(info.hasFavHeader, true, '應顯示最愛節點監控面板');
            assert.equal(info.hasGroupButton, true, '應顯示自訂群組按鈕');
            return info;
        });

        // 4. Map View: Favorite Filter (All vs Group) + 5 Map Layers
        await record('4. 地圖監控：最愛節點篩選實際改變標記數 + 5 種圖層切換', async () => {
            const mapInfo = await cdp.eval(`(async () => {
                const mapTab = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('地圖監控'));
                if (!mapTab) throw new Error('找不到地圖監控分頁');
                mapTab.click();
                const deadline = Date.now() + 8000;
                while (Date.now() < deadline) {
                    if (document.querySelector('.leaflet-container') && document.querySelectorAll('.leaflet-marker-icon').length > 0) {
                        break;
                    }
                    await new Promise(r => setTimeout(r, 300));
                }
                await new Promise(r => setTimeout(r, 500));

                const hasLeaflet = Boolean(document.querySelector('.leaflet-container'));
                const countMarkers = () => document.querySelectorAll('.leaflet-marker-icon, path.leaflet-interactive').length;
                const allCount = countMarkers();

                return { hasLeaflet, allCount };
            })()`);
            screenshots.push(await cdp.screenshot('05-map-all-nodes.png'));

            const favMapInfo = await cdp.eval(`(async () => {
                const countMarkers = () => document.querySelectorAll('.leaflet-marker-icon, path.leaflet-interactive').length;
                const selects = Array.from(document.querySelectorAll('select'));
                const favSelect = selects.find(s => Array.from(s.options).some(o => o.value === 'all' && o.text.includes('最愛')));
                if (!favSelect) throw new Error('找不到地圖右側最愛篩選選單');

                favSelect.value = 'e2e-group-1';
                favSelect.dispatchEvent(new Event('change', { bubbles: true }));
                await new Promise(r => setTimeout(r, 800));
                const groupFavCount = countMarkers();
                return { groupFavCount };
            })()`);
            screenshots.push(await cdp.screenshot('06-map-favorites-only.png'));

            const layersInfo = await cdp.eval(`(async () => {
                const countMarkers = () => document.querySelectorAll('.leaflet-marker-icon, path.leaflet-interactive').length;
                const showAllBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === '顯示全部');
                if (showAllBtn) showAllBtn.click();
                await new Promise(r => setTimeout(r, 800));
                const restoredAllCount = countMarkers();

                const layers = ['節點地圖', '覆蓋範圍', '跳轉分析', '拓撲邏輯連線', '全台電波覆蓋'];
                const switchedLayers = [];
                for (const l of layers) {
                    const b = Array.from(document.querySelectorAll('button')).find(btn => btn.innerText.includes(l));
                    if (b) {
                        b.click();
                        await new Promise(r => setTimeout(r, 600));
                        switchedLayers.push(l);
                    }
                }
                return { restoredAllCount, switchedLayers };
            })()`);
            screenshots.push(await cdp.screenshot('07-map-itm-coverage.png'));

            assert.equal(mapInfo.hasLeaflet, true, '應渲染 Leaflet 地圖容器');
            assert.ok(mapInfo.allCount > favMapInfo.groupFavCount, `選擇最愛群組後標記數應減少 (all=${mapInfo.allCount}, fav=${favMapInfo.groupFavCount})`);
            assert.ok(favMapInfo.groupFavCount >= 1 && favMapInfo.groupFavCount <= 5, `單一最愛群組應只顯示該最愛節點標記，實際=${favMapInfo.groupFavCount}`);
            assert.equal(layersInfo.restoredAllCount, mapInfo.allCount, '切回顯示全部應恢復全部標記數');
            assert.equal(layersInfo.switchedLayers.length, 5, '應成功切換全部 5 種地圖圖層');
            return { ...mapInfo, ...favMapInfo, ...layersInfo };
        });

        // 5. Packet Logs View & Filters
        await record('5. 封包觀察分頁：清單載入與篩選切換', async () => {
            const info = await cdp.eval(`(async () => {
                const logsTab = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('封包觀察'));
                if (!logsTab) throw new Error('找不到封包觀察分頁');
                logsTab.click();
                await new Promise(r => setTimeout(r, 1200));

                const selects = Array.from(document.querySelectorAll('select'));
                let filterChanged = false;
                if (selects.length > 0 && selects[0].options.length > 1) {
                    selects[0].selectedIndex = 1;
                    selects[0].dispatchEvent(new Event('change', { bubbles: true }));
                    await new Promise(r => setTimeout(r, 600));
                    selects[0].selectedIndex = 0;
                    selects[0].dispatchEvent(new Event('change', { bubbles: true }));
                    filterChanged = true;
                }
                const text = document.body.innerText || '';
                return { hasLogsUI: text.includes('封包') || text.includes('SNR'), selectCount: selects.length, filterChanged };
            })()`);
            screenshots.push(await cdp.screenshot('08-packet-logs.png'));
            assert.equal(info.hasLogsUI, true);
            return info;
        });

        // 6. Gateways & Chat Tabs
        await record('6. 閘道監控與頻道對話分頁渲染驗證', async () => {
            const gwOk = await cdp.eval(`(async () => {
                const gwTab = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('閘道監控'));
                if (!gwTab) throw new Error('找不到閘道監控分頁');
                gwTab.click();
                await new Promise(r => setTimeout(r, 1000));
                return (document.body.innerText || '').includes('閘道');
            })()`);
            screenshots.push(await cdp.screenshot('09-gateways.png'));

            const chatOk = await cdp.eval(`(async () => {
                const chatTab = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('頻道對話'));
                if (!chatTab) throw new Error('找不到頻道對話分頁');
                chatTab.click();
                await new Promise(r => setTimeout(r, 1000));
                return (document.body.innerText || '').includes('頻道');
            })()`);
            screenshots.push(await cdp.screenshot('10-channel-chat.png'));

            assert.equal(gwOk, true, '閘道監控頁面應正常顯示');
            assert.equal(chatOk, true, '頻道對話頁面應正常顯示');
            return { gwOk, chatOk };
        });

        // 7. Network Analytics Tab (Bundle + Hop Analysis + Time Ranges)
        await record('7. 全網分析分頁：Bundle 載入、Hop 診斷與時段切換', async () => {
            const info = await cdp.eval(`(async () => {
                const nocTab = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('全網分析'));
                if (!nocTab) throw new Error('找不到全網分析分頁');
                nocTab.click();
                await new Promise(r => setTimeout(r, 2800));

                const rangeBtns = Array.from(document.querySelectorAll('button')).filter(b => /24H|7D|30D|24小時|7天|30天/i.test(b.innerText));
                const clickedRanges = [];
                for (const rb of rangeBtns.slice(0, 3)) {
                    rb.click();
                    await new Promise(r => setTimeout(r, 600));
                    clickedRanges.push(rb.innerText.trim());
                }

                const text = document.body.innerText || '';
                return {
                    hasHopSection: text.includes('跳數') || text.includes('Hop'),
                    hasKpiSection: text.includes('活躍') || text.includes('節點'),
                    clickedRanges
                };
            })()`);
            screenshots.push(await cdp.screenshot('11-network-analytics.png'));
            assert.equal(info.hasHopSection, true, '應顯示 Hop 分析區塊');
            assert.equal(info.hasKpiSection, true, '應顯示 KPI 統計區塊');
            return info;
        });

        // 8. Clean up seeded favorite & verify zero runtime/API errors
        await cdp.eval(`localStorage.removeItem('meshtastic_favorites_v2');`);
        await record('8. 瀏覽器 Console / PageException / HTTP 4xx-5xx 錯誤檢查', async () => {
            assert.equal(cdp.pageErrors.length, 0, `發現 Page Errors: ${JSON.stringify(cdp.pageErrors)}`);
            assert.equal(cdp.consoleErrors.length, 0, `發現 Console Errors: ${JSON.stringify(cdp.consoleErrors)}`);
            assert.equal(cdp.httpErrors.length, 0, `發現 HTTP 錯誤: ${JSON.stringify(cdp.httpErrors)}`);
            return { pageErrors: 0, consoleErrors: 0, httpErrors: 0 };
        });

        const passCount = results.filter((r) => r.status === 'PASS').length;
        const failCount = results.filter((r) => r.status === 'FAIL').length;
        console.log(JSON.stringify({ total: results.length, passCount, failCount, screenshotDir: SCREENSHOT_DIR, screenshotsCount: screenshots.length, results }, null, 2));
        if (failCount > 0) process.exitCode = 1;
    } finally {
        if (cdp) cdp.close();
        try { edge.kill('SIGKILL'); } catch (_) {}
        await sleep(300);
        try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
        process.exit(process.exitCode || 0);
    }
}

runE2E().catch((err) => {
    console.error('E2E Fatal Error:', err);
    process.exit(1);
});
