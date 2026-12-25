// 真实浏览器入口验证：用宿主 React 19 + react-dom/client 挂载 client.js 的真实 CodewikiPanel，
// 后端挂 index.js installWebServer 的真实 HTTP 端点（隔离 JOBS_FILE / REPOS_FILE）。
// 运行：node tests/browser-panel-harness.mjs
// 依赖：Windows 本机 Edge（msedge.exe），React chunk 自动从宿主 app.asar 用 ELECTRON_RUN_AS_NODE 提取到临时目录。
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-browser-harness-'))
fs.writeFileSync(path.join(tmp, 'jobs.json'), JSON.stringify({ jobs: [
  { id: 'j-browser-1', cwd: 'E:\\ik\\Documents\\trae_projects\\1\\dsh plugin\\dsh-codewiki', kind: 'stale', stage: 'done', status: 'done', createdAt: new Date(Date.now() - 3600000).toISOString(), startedAt: new Date(Date.now() - 3500000).toISOString(), finishedAt: new Date(Date.now() - 3400000).toISOString(), taskList: Array.from({ length: 120 }, (_, i) => ({ id: `t${i}`, title: `article-${i}`, status: 'done' })) },
] }))
fs.writeFileSync(path.join(tmp, 'repos.json'), JSON.stringify({ repos: [
  path.join(root),
  'C:\\Users\\ik',
  'C:\\Windows\\System32',
  'D:\\definitely-not-existing-dir-xyz',
] }))
process.env.DSH_CODEWIKI_JOBS_FILE = path.join(tmp, 'jobs.json')
process.env.DSH_CODEWIKI_REPOS_FILE = path.join(tmp, 'repos.json')
process.env.DSH_CODEWIKI_LOGS_DIR = path.join(tmp, 'logs')
fs.mkdirSync(path.join(tmp, 'logs'), { recursive: true })
// 造一份 400KB 的引擎日志，验证面板轮询不再整份传输（页面不直接请求日志，这里验证 /jobs 响应体积）
fs.writeFileSync(path.join(process.env.DSH_CODEWIKI_LOGS_DIR, 'j-browser-1.log'), 'x'.repeat(400 * 1024))

const { installWebServer } = await import(pathToFileURL(path.join(root, 'index.js')).href)
const routes = new Map()
const ctx = {
  inject(deps, cb) {
    if (deps.includes('workspaceRegistry')) { cb({ workspaceRegistry: { list: () => [] } }); return }
    if (deps.includes('webServer')) cb({ webServer: { register: (r) => routes.set(r.path, r) } })
  },
}
const service = { list: () => [], listActiveCwds: () => [], findSummary: () => null }
installWebServer(ctx, service, { config: { autoUpdate: false, autoUpdateMin: 15, workspaceOnly: true }, schedState: { pendingConfirm: [], excludeVersion: 0 } })

// 提取 React chunk 到 tmp
const bundlesDir = path.join(tmp, 'bundles')
fs.mkdirSync(bundlesDir, { recursive: true })
const electron = process.env.DSH_ELECTRON_EXE || 'C:\\Users\\ik\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe'
const extract = spawnSync(electron, ['-e', `
const fs = require('fs');
const src = 'C:/Users/ik/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-ui-react/lib/';
const dest = process.argv[1];
for (const f of ['client.rolldown-runtime.js','client.react.js','client.react-dom.js','client.react-dom-client.js','client.react-jsx-runtime.js']) fs.copyFileSync(src + f, dest + '/' + f);
`, bundlesDir], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' })
if (extract.status !== 0) { console.error('提取 React chunk 失败:', extract.stderr); process.exit(1) }

const clientSrc = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
const bootScript = `
window.__cwTest = { mountDone: false, errors: [], renderTimes: [] };
window.addEventListener('error', (e) => window.__cwTest.errors.push(String(e.message || e)));
window.addEventListener('unhandledrejection', (e) => window.__cwTest.errors.push('rejection: ' + String(e.reason && e.reason.stack || e.reason)));
const chunks = {};
const cache = {};
const pendingQueue = [];
window.__ModuleLoader__ = {
  load(spec) {
    if (spec && spec.factory) {
      if (spec.chunk) {
        pendingQueue.push(spec);
        if (spec.deps) for (const d of spec.deps) {} // 依赖脚本已按顺序在 HTML 中同步加载
      } else {
        window.__cwPluginFactory = spec.factory;
      }
    }
  }
};
window.__requireChunk = function(name) {
  if (cache[name]) return cache[name];
  const spec = pendingQueue.find((s) => s.chunk === name);
  if (!spec) throw new Error('chunk not loaded: ' + name);
  const localRequire = (id) => {
    if (id.startsWith('.')) return window.__requireChunk(id.replace(/^\\.\\//, ''));
    return window.__hostRequire ? window.__hostRequire(id) : {};
  };
  const exports = spec.factory(localRequire);
  cache[name] = exports;
  return exports;
};
const prim = {
  Switch: (p) => react.createElement('input', { type: 'checkbox', checked: !!p.checked, onChange: (e) => p.onChange && p.onChange(e.target.checked) }),
  Button: (p) => react.createElement('button', { onClick: p.onClick, disabled: p.disabled, type: 'button' }, p.children),
  Input: (p) => react.createElement('input', { value: p.value || '', onChange: (e) => p.onChange && p.onChange(e.target.value) }),
  Tag: (p) => react.createElement('span', { 'data-tag': '' }, p.children),
  MarkdownText: (p) => react.createElement('div', null, p.children || p.text || ''),
  SegmentedTabs: (p) => react.createElement('div', null, (p.items || p.tabs || []).map((t) => react.createElement('button', { key: t.key || t.id, onClick: () => p.onChange && p.onChange(t.key || t.id) }, t.label || t.title))),
};
window.__hostRequire = (id) => {
  if (id === 'react') return window.__react;
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return window.__prim;
  return {};
};
const origFetch = window.fetch.bind(window);
window.__cwRequests = [];
window.fetch = (input, init) => {
  const url = String(input && input.url ? input.url : input);
  const t0 = performance.now();
  return origFetch(input, init).then((res) => {
    window.__cwRequests.push({ url, ms: Math.round(performance.now() - t0), status: res.status });
    return res;
  });
};
`

const htmlClean = `<!doctype html><html><head><meta charset="utf-8"><title>cw-panel-browser-harness</title></head>
<body><div id="root"></div>
<script src="/harness-boot.js"></script>
<script src="/bundles/client.rolldown-runtime.js"></script>
<script src="/bundles/client.react.js"></script>
<script src="/bundles/client.react-dom.js"></script>
<script src="/bundles/client.react-dom-client.js"></script>
<script src="/bundles/client.react-jsx-runtime.js"></script>
<script src="/harness-react-init.js"></script>
<script src="/client.js"></script>
<script src="/harness-mount.js"></script>
</body></html>`

const harnessBootJs = bootScript
const harnessReactInitJs = `
window.__react = window.__requireChunk('client.react.js');
window.__prim = ${JSON.stringify(null)}; // 占位，下面直接赋值组件
window.__prim = (function() {
  const React = window.__react;
  return {
    Switch: (p) => React.createElement('input', { type: 'checkbox', checked: !!p.checked, onChange: (e) => p.onChange && p.onChange(e.target.checked) }),
    Button: (p) => React.createElement('button', { onClick: p.onClick, disabled: p.disabled, type: 'button' }, p.children),
    Input: (p) => React.createElement('input', { value: p.value || '', onChange: (e) => p.onChange && p.onChange(e.target.value) }),
    Tag: (p) => React.createElement('span', { 'data-tag': '' }, p.children),
    MarkdownText: (p) => React.createElement('div', null, p.children || p.text || ''),
    SegmentedTabs: (p) => React.createElement('div', null, (p.items || p.tabs || []).map((t) => React.createElement('button', { key: t.key || t.id, onClick: () => p.onChange && p.onChange(t.key || t.id) }, t.label || t.title))),
  };
})();
const rdcMod = window.__requireChunk('client.react-dom-client.js');
window.__ReactDOMClient = (rdcMod && rdcMod.createRoot) ? rdcMod : (rdcMod && rdcMod.default ? rdcMod.default : rdcMod);
`
const harnessMountJs = `
(function() {
  const React = window.__hostRequire('react');
  const ReactDOMClient = window.__ReactDOMClient;
  const ctx = {
    locale: { bind: () => (k) => k, register: () => () => {} },
    effect: (fn) => { try { return fn() } catch (e) { console.error('effect err', e); return () => {} } },
    configForms: {
      get: () => ({ getSnapshot: () => ({ status: 'ready', value: { excludePaths: '' }, writable: false }), subscribe: () => () => {}, mutate: async () => true }),
      whileServed: (ns, fn) => fn(),
    },
    slots: {
      inject: (name, fn) => { const r = fn && fn(); return () => r && r(); },
      register: (opts, Comp) => { if (opts && opts.name === 'main') window.__CodewikiPanel = Comp; },
    },
  };
  const localesZh = window.__zhLocale || {};
  ctx.locale.bind = () => (k) => localesZh[k] || k;
  const pluginObj = window.__lastPluginLoad.factory(window.__hostRequire);
  pluginObj.apply(ctx);
  const Comp = window.__CodewikiPanel;
  window.__cwTest.t0 = performance.now();
  const root = ReactDOMClient.createRoot(document.getElementById('root'));
  window.__cwRoot = root;
  root.render(React.createElement(Comp));
  setInterval(() => {
    const txt = document.body.innerText || '';
    const reposBox = document.querySelector('[data-dscw-repos]');
    const hasReposLoaded = reposBox && reposBox.getAttribute('data-state') !== 'loading' && reposBox.children.length > 0;
    if (window.__cwTest.firstNonZeroAt === undefined && hasReposLoaded) {
      window.__cwTest.firstNonZeroAt = Math.round(performance.now() - window.__cwTest.t0);
      window.__cwTest.firstContentAt = window.__cwTest.firstNonZeroAt;
    }
    window.__cwTest.bodySnippet = txt.slice(0, 600);
  }, 20);
})();
`
const harnessBootJsFinal = harnessBootJs
  .replace('window.__ModuleLoader__ = {', 'window.__lastPluginLoad = null;\nwindow.__ModuleLoader__ = {')
  .replace('window.__cwPluginFactory = spec.factory;', 'window.__lastPluginLoad = spec; window.__cwPluginFactory = spec.factory;')
  .replace('ctx.locale.bind = () =>', 'ctx.locale.bind = () =>')


const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname
  try {
    if (pathname === '/' || pathname === '/index.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(htmlClean); return }
    if (pathname === '/harness-boot.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); res.end(harnessBootJsFinal); return }
    if (pathname === '/harness-react-init.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); res.end(harnessReactInitJs); return }
    if (pathname === '/harness-mount.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); res.end(harnessMountJs); return }
    if (pathname === '/client.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); res.end(clientSrc); return }
    if (pathname.startsWith('/bundles/')) {
      const p = path.join(bundlesDir, path.basename(pathname))
      res.writeHead(200, { 'Content-Type': 'application/javascript' }); res.end(fs.readFileSync(p)); return
    }
    const r = routes.get(pathname)
    if (!r) { res.writeHead(404); res.end('not found'); return }
    await Promise.resolve(r.handler(req, res))
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: String(e?.stack || e) }))
  }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const baseUrl = `http://127.0.0.1:${server.address().port}/`

// 启动 Edge headless + CDP
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const debugPort = 19200 + Math.floor(Math.random() * 800)
const userData = path.join(tmp, 'edge-profile')
const child = spawn(edge, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${debugPort}`, `--user-data-dir=${userData}`, 'about:blank',
], { stdio: 'ignore', windowsHide: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let ws
try {
  let targets = null
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`)
      targets = await r.json()
      if (targets.length) break
    } catch {}
    await sleep(250)
  }
  const page = targets.find((t) => t.type === 'page')
  ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  let idSeq = 1
  const pending = new Map()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data))
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
  }
  const cdp = (method, params = {}) => new Promise((resolve) => {
    const id = idSeq++
    pending.set(id, resolve)
    ws.send(JSON.stringify({ id, method, params }))
  })
  await cdp('Runtime.enable')
  await cdp('Page.enable')
  await cdp('Page.navigate', { url: baseUrl })
  // 等挂载完成与首次仓库数据到达
  let finalEval
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    finalEval = await cdp('Runtime.evaluate', { expression: `JSON.stringify({ test: window.__cwTest, hasPanel: !!window.__CodewikiPanel, innerText: document.body.innerText.slice(0, 800), tabLabels: Array.from(document.querySelectorAll('[data-dscw-p-tab]')).map(x => x.textContent) })`, returnByValue: true })
    const val = finalEval?.result?.result?.value
    if (val) {
      const parsed = JSON.parse(val)
      if (parsed.test && parsed.test.firstContentAt !== undefined) break
    }
  }
  const initial = JSON.parse(finalEval.result.result.value)
  console.log('--- 首次渲染快照 ---')
  console.log(JSON.stringify(initial, null, 2))

  // 切到「任务」再切回「总览」，验证总览常驻挂载不闪假空态、不重新全量拉 jobs
  const switchExpr = `new Promise((resolve) => {
    const tabs = Array.from(document.querySelectorAll('[data-dscw-p-tab]'));
    const before = window.__cwRequests.length;
    if (tabs[1]) tabs[1].click();
    const during = document.body.innerText;
    setTimeout(() => {
      const back = Array.from(document.querySelectorAll('[data-dscw-p-tab]'))[0];
      if (back) back.click();
      setTimeout(() => {
        const ov = document.querySelector('div[style*="display: block"]');
        resolve(JSON.stringify({
          requestsDuringSwitch: window.__cwRequests.slice(before).map(r => r.url),
          bodyAfterReturnHasStats: (document.querySelector('[data-dscw-repos]')?.children.length ?? 0) > 0,
          noEmptyFalseFlash: !document.querySelector('[data-dscw-repos][data-state="loading"]'),
          overviewDisplay: ov ? ov.style.display : 'none',
        }));
      }, 150);
    }, 200);
  })`
  const switched = await cdp('Runtime.evaluate', { expression: switchExpr, awaitPromise: true, returnByValue: true })
  console.log('--- 切 Tab 往返快照 ---')
  console.log(switched.result?.result?.value ?? JSON.stringify(switched))
} catch (e) {
  console.error('浏览器验证异常:', e)
  process.exitCode = 1
} finally {
  try { ws?.close() } catch {}
  try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
  server.close()
}
