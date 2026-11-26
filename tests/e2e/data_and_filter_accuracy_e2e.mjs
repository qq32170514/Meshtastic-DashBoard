import fs from 'fs';
import os from 'os';
import path from 'path';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';

const EDGE_PATH = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const CDP_PORT = Number(process.env.E2E_CDP_PORT || 9236);
const BASE_URL = process.env.E2E_BASE_URL || 'http://localhost:5173/';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDPClient {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.id = 1;
        this.pending = new Map();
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
            }
        });
    }
    send(method, params = {}, timeoutMs = 15000) {
        const id = this.id++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`CDP timeout on ${method}`));
            }, timeoutMs);
            this.pending.set(id, {
                resolve: (v) => { clearTimeout(timer); resolve(v); },
                reject: (e) => { clearTimeout(timer); reject(e); }
            });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }
    async eval(expression, timeoutMs = 15000) {
        const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
        if (res.exceptionDetails) {
            throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval error');
        }
        return res.result?.value;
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

async function run() {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-accuracy-e2e-'));
    const edge = spawn(EDGE_PATH, [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${userDataDir}`,
        '--window-size=1440,900',
        'about:blank'
    ], { stdio: 'ignore', windowsHide: true });

    const checks = [];
    const verify = async (name, fn) => {
        try {
            const detail = await fn();
            checks.push({ name, status: 'PASS', detail });
        } catch (err) {
            checks.push({ name, status: 'FAIL', error: err.message });
        }
    };

    let cdp;
    try {
        const wsUrl = await waitForServerAndCdp(CDP_PORT, BASE_URL);
        cdp = new CDPClient(wsUrl);
        await cdp.connect();
        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('Page.navigate', { url: BASE_URL });
        await sleep(3800);

        await cdp.eval(`(() => {
            const closeBtn = Array.from(document.querySelectorAll('button')).find(b => /關閉|我知道了|確認|×|Close/i.test(b.innerText));
            if (closeBtn) closeBtn.click();
        })()`);
        await sleep(300);

        // Check 1: Packet Logs Filter & Pagination Accuracy vs API
        await verify('1. 封包觀察篩選器與分頁準確性 (UI vs /api/packets)', async () => {
            const res = await cdp.eval(`(async () => {
                const logsTab = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('封包觀察'));
                logsTab.click();
                await new Promise(r => setTimeout(r, 1500));

                // Get API ground-truth for TEXT_MESSAGE_APP vs POSITION_APP
                const [apiText, apiPos, apiCountAll] = await Promise.all([
                    fetch('/api/packets?portnum=TEXT_MESSAGE_APP&limit=10').then(r => r.json()),
                    fetch('/api/packets?portnum=POSITION_APP&limit=10').then(r => r.json()),
                    fetch('/api/packets/count').then(r => r.json())
                ]);

                // Verify API rows strictly match requested portnum
                const textRowsValid = apiText.every(p => ['TEXT_MESSAGE_APP', 'TEXT_MESSAGE', '1', 1].includes(p.portnum));
                const posRowsValid = apiPos.every(p => ['POSITION_APP', 'POSITION', '3', 3].includes(p.portnum));

                // Test UI portnum <select> filter using React-compatible value setter
                const selects = Array.from(document.querySelectorAll('select'));
                const portSelect = selects.find(s => s.options[0]?.value === 'ALL' && Array.from(s.options).some(o => /POSITION/i.test(o.value)));
                let uiFilteredMatch = false;
                if (portSelect) {
                    const posOpt = Array.from(portSelect.options).find(o => /POSITION/i.test(o.value));
                    const selectSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
                    if (portSelect._valueTracker) portSelect._valueTracker.setValue('__force__');
                    selectSetter.call(portSelect, posOpt.value);
                    portSelect.dispatchEvent(new Event('change', { bubbles: true }));
                    const deadline = Date.now() + 6000;
                    while (Date.now() < deadline) {
                        const rows = Array.from(document.querySelectorAll('tbody tr'));
                        if (rows.length > 0 && rows.every(tr => /POSITION/i.test(tr.innerText))) {
                            uiFilteredMatch = true;
                            break;
                        }
                        await new Promise(r => setTimeout(r, 250));
                    }
                    var debugPortVal = portSelect.value;
                    var debugFirstRow = document.querySelector('tbody tr')?.innerText || null;
                    if (portSelect._valueTracker) portSelect._valueTracker.setValue('__force__');
                    selectSetter.call(portSelect, 'ALL');
                    portSelect.dispatchEvent(new Event('change', { bubbles: true }));
                    await new Promise(r => setTimeout(r, 700));
                }

                // Test pagination: wait for loadingPackets to finish (Next button enabled), then click Next Page
                let nextBtn = null;
                const btnDeadline = Date.now() + 8000;
                while (Date.now() < btnDeadline) {
                    const candidate = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('下一頁'));
                    if (candidate && !candidate.disabled && (document.querySelector('tbody')?.innerText || '').length > 0) {
                        nextBtn = candidate;
                        break;
                    }
                    await new Promise(r => setTimeout(r, 250));
                }
                const beforePageText = (document.querySelector('tbody')?.innerText || '').slice(0, 300);
                let pageChanged = false;
                if (nextBtn) {
                    nextBtn.click();
                    const pDeadline = Date.now() + 8000;
                    while (Date.now() < pDeadline) {
                        const afterPageText = (document.querySelector('tbody')?.innerText || '').slice(0, 300);
                        if (afterPageText && afterPageText !== beforePageText) {
                            pageChanged = true;
                            break;
                        }
                        await new Promise(r => setTimeout(r, 250));
                    }
                }

                    return {
                    totalCountApi: apiCountAll.count,
                    textRowsCount: apiText.length,
                    posRowsCount: apiPos.length,
                    textRowsValid,
                    posRowsValid,
                    uiFilteredMatch,
                    portSelectValue: typeof debugPortVal !== 'undefined' ? debugPortVal : null,
                    sampleRowText: typeof debugFirstRow !== 'undefined' ? debugFirstRow : null,
                    pageChanged
                };
            })()`, 30000);
            assert.equal(res.textRowsValid, true, 'API TEXT_MESSAGE_APP 篩選不得包含其他類型');
            assert.equal(res.posRowsValid, true, 'API POSITION_APP 篩選不得包含其他類型');
            assert.equal(res.uiFilteredMatch, true, `UI 封包類型篩選應顯示正確類型 (port=${res.portSelectValue}, row=${res.sampleRowText})`);
            assert.equal(res.pageChanged, true, '點擊下一頁應切換到不同封包頁');
            return res;
        });

        // Check 2: Node List Search & Role Filter Accuracy
        await verify('2. 節點清單搜尋與角色篩選準確性', async () => {
            const res = await cdp.eval(`(async () => {
                const nodeTab = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('節點清單'));
                nodeTab.click();
                await new Promise(r => setTimeout(r, 1500));

                const allNodes = await fetch('/api/node-status').then(r => r.json());
                const target = allNodes.find(n => n.short_name && n.short_name.length >= 3 && n.node_id) || allNodes[0];

                const searchInput = document.querySelector('input[placeholder*="搜尋"], input[type="search"], input[type="text"]');
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                setter.call(searchInput, target.node_id);
                searchInput.dispatchEvent(new Event('input', { bubbles: true }));
                await new Promise(r => setTimeout(r, 600));

                const filteredText = document.body.innerText || '';
                const containsTarget = filteredText.includes(target.node_id) || (target.short_name && filteredText.includes(target.short_name));

                // Reset search
                setter.call(searchInput, '');
                searchInput.dispatchEvent(new Event('input', { bubbles: true }));
                await new Promise(r => setTimeout(r, 500));

                return {
                    apiNodeCount: allNodes.length,
                    searchedId: target.node_id,
                    containsTarget
                };
            })()`);
            assert.equal(res.containsTarget, true, '搜尋特定節點 ID 後清單應準確顯示該節點');
            return res;
        });

        // Check 3: Map Node Count & Map Search Input Accuracy
        await verify('3. 地圖監控節點數量一致性與地圖搜尋過濾準確性', async () => {
            const res = await cdp.eval(`(async () => {
                const mapTab = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('地圖監控'));
                mapTab.click();
                const deadline = Date.now() + 8000;
                while (Date.now() < deadline) {
                    if (document.querySelector('.leaflet-container') && document.querySelectorAll('.leaflet-marker-icon').length > 0) break;
                    await new Promise(r => setTimeout(r, 250));
                }

                const allNodes = await fetch('/api/node-status').then(r => r.json());
                const headerMatch = (document.body.innerText || '').match(/MAP VISUALIZATION:\\s*(\\d+)\\s*NODES/i);
                const uiTotalNodes = headerMatch ? Number(headerMatch[1]) : -1;

                // Test map search autocomplete input ("搜尋地圖上的節點...")
                const mapSearch = document.querySelector('input[placeholder*="搜尋地圖上的節點"]');
                let searchDropdownFound = false;
                if (mapSearch) {
                    const target = allNodes.find(n => n.latitude && n.longitude && n.node_id);
                    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                    setter.call(mapSearch, target.node_id);
                    mapSearch.dispatchEvent(new Event('input', { bubbles: true }));
                    await new Promise(r => setTimeout(r, 500));
                    searchDropdownFound = (document.body.innerText || '').includes(target.node_id);
                    setter.call(mapSearch, '');
                    mapSearch.dispatchEvent(new Event('input', { bubbles: true }));
                }

                return {
                    apiTotalNodes: allNodes.length,
                    uiTotalNodes,
                    searchDropdownFound
                };
            })()`);
            assert.equal(res.uiTotalNodes, res.apiTotalNodes, `地圖顯示節點總數應與 API 一致 (UI=${res.uiTotalNodes}, API=${res.apiTotalNodes})`);
            assert.equal(res.searchDropdownFound, true, '地圖搜尋應於候選清單顯示目標節點');
            return res;
        });

        // Check 4: Network Analytics Numbers vs /api/analytics/bundle Ground-Truth
        await verify('4. 全網分析數字準確性 (UI vs /api/analytics/bundle)', async () => {
            const res = await cdp.eval(`(async () => {
                const nocTab = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('全網分析'));
                nocTab.click();
                await new Promise(r => setTimeout(r, 3000));

                const bundle = await fetch('/api/analytics/bundle?range=7d').then(r => r.json());
                const text = document.body.innerText || '';
                const activeStr = String(bundle.kpi?.activeNodes ?? '');
                const avgActualStr = String(bundle.hopAnalysis?.avgActualHops ?? '');
                const avgConfStr = String(bundle.hopAnalysis?.avgConfiguredHops ?? '');

                return {
                    activeNodesApi: bundle.kpi?.activeNodes,
                    avgActualHopsApi: bundle.hopAnalysis?.avgActualHops,
                    avgConfiguredHopsApi: bundle.hopAnalysis?.avgConfiguredHops,
                    uiHasActiveNodes: activeStr ? text.includes(activeStr) : false,
                    uiHasAvgActual: avgActualStr ? text.includes(avgActualStr) : false,
                    uiHasAvgConf: avgConfStr ? text.includes(avgConfStr) : false
                };
            })()`, 45000);
            assert.equal(res.uiHasActiveNodes, true, `UI 應顯示與 API 相符之活躍節點數 (${res.activeNodesApi})`);
            assert.equal(res.uiHasAvgActual, true, `UI 應顯示與 API 相符之平均實際跳數 (${res.avgActualHopsApi})`);
            assert.equal(res.uiHasAvgConf, true, `UI 應顯示與 API 相符之平均設定跳數 (${res.avgConfiguredHopsApi})`);
            return res;
        });

        const passCount = checks.filter((c) => c.status === 'PASS').length;
        const failCount = checks.filter((c) => c.status === 'FAIL').length;
        console.log(JSON.stringify({ total: checks.length, passCount, failCount, checks }, null, 2));
        if (failCount > 0) process.exitCode = 1;
    } finally {
        if (cdp) cdp.close();
        try { edge.kill('SIGKILL'); } catch (_) {}
        await sleep(300);
        try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
        process.exit(process.exitCode || 0);
    }
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});

