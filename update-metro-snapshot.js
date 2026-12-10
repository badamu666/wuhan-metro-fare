#!/usr/bin/env node
/**
 * 武汉地铁票价查询页 —— 手动刷新「线路 / 站点快照」
 * =================================================
 * 页面：https://metro-wh.yes86.site/  （仓库 badamu666/wuhan-metro-fare）
 *
 * 为什么需要它：
 *   页面里的「线路 / 站点 / 线路颜色」是内嵌快照（官方列表接口的 CORS 响应头不合规，
 *   浏览器无法跨域读取，所以不能实时拉）。官方开通新线、延伸线路或给车站改名后，
 *   需要重新生成快照并发布，页面才能查到新站。
 *   票价 / 耗时 / 换乘方案是实时的，不需要刷新。
 *
 * 用法：
 *   node update-metro-snapshot.js            抓取 → 比对 → 确认 → 发布 → 验证
 *   node update-metro-snapshot.js --check    只比对，不发布（先看官方有没有变）
 *   node update-metro-snapshot.js --yes      跳过确认，直接发布
 *   node update-metro-snapshot.js --force    即使数据没变也发布
 *
 * 可选参数 / 环境变量：
 *   --repo owner/name      仓库（默认 badamu666/wuhan-metro-fare，或环境变量 METRO_REPO）
 *   --token <token>        GitHub Token（或环境变量 GITHUB_TOKEN；都没有时用 git credential helper）
 *   --allow-suspicious     数据量异常偏少时仍继续（默认拒绝发布，防止把残缺数据推上线）
 *
 * 依赖：Node.js 18+（用到全局 fetch）、能访问 wuhanrt.com 与 api.github.com。
 * 不会改动页面其它部分，只替换 <script id="snapshot"> 这一段。
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { execSync } = require('child_process');

// ---------------- 参数 ----------------
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };

const CHECK_ONLY = flag('--check');
const YES = flag('--yes') || flag('-y');
const FORCE = flag('--force');
const ALLOW_SUSPICIOUS = flag('--allow-suspicious');

const REPO = opt('--repo') || process.env.METRO_REPO || 'badamu666/wuhan-metro-fare';
const [OWNER, REPO_NAME] = REPO.split('/');
if (!OWNER || !REPO_NAME) { console.error('仓库格式应为 owner/name，当前：' + REPO); process.exit(2); }
const API = `https://api.github.com/repos/${OWNER}/${REPO_NAME}`;

const LINES_API = 'https://www.wuhanrt.com/helios/api/rest/metroLine/queryAllList';
const STATIONS_API = 'https://www.wuhanrt.com/helios/api/rest/metroSite/queryAllList';
const PAGES_URL = `https://${OWNER}.github.io/${REPO_NAME}/`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- 凭据 ----------------
function getToken() {
  const fromArg = opt('--token');
  if (fromArg) return fromArg;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    // 注意：不能用 `printf ... | git credential fill`——printf 是 Unix 命令，
    // 在 cmd.exe（双击 .bat 的环境）里不存在。这里用 execSync 的 input 选项
    // 直接把内容写进 git 的 stdin，Windows / macOS / Linux 都能用。
    const out = execSync('git credential fill', {
      encoding: 'utf8',
      input: 'protocol=https\nhost=github.com\n\n',
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' })
    });
    const m = out.match(/^password=(.*)$/m);
    if (m && m[1]) return m[1];
  } catch (e) { /* 忽略，走下面的报错 */ }
  return null;
}

const TOKEN = getToken();
if (!TOKEN) {
  console.error('拿不到 GitHub 凭据。请任选其一：');
  console.error('  1) 设环境变量：set GITHUB_TOKEN=你的token');
  console.error('  2) 命令行传：  node update-metro-snapshot.js --token 你的token');
  console.error('  3) 让 git 记住凭据（Windows 凭据管理器里已有 badamu666 的 token 时可直接用）');
  process.exit(2);
}

const H = {
  'Authorization': 'Bearer ' + TOKEN,
  'Accept': 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'Content-Type': 'application/json'
};

async function gh(method, p, body) {
  const r = await fetch(API + p, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  const txt = await r.text();
  let j = null; try { j = JSON.parse(txt); } catch (e) {}
  return { status: r.status, ok: r.ok, j, txt };
}

function ask(q) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) { resolve(null); return; }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(q, (a) => { rl.close(); resolve(a.trim()); });
  });
}

// 抓 JSON：node fetch 优先；失败则依次退回 curl（不同 TLS 栈 / 强制 IPv4 / 放宽加密套件）。
// 云端 runner 上 node 的 undici 可能因 TLS 或 IPv6 问题失败，curl 往往能过。
async function fetchJson(url) {
  const errors = [];
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } catch (e) { errors.push('fetch: ' + e.message); }

  const variants = [
    ['curl 默认', ['-sS', '-m', '25']],
    ['curl IPv4', ['-sS', '-m', '25', '-4']],
    ['curl 宽松TLS', ['-sS', '-m', '25', '-4', '--tlsv1.2', '--ciphers', 'DEFAULT@SECLEVEL=1']]
  ];
  for (const [label, args] of variants) {
    try {
      const out = execSync('curl ' + args.concat([url]).map((a) => JSON.stringify(a)).join(' '),
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      const j = JSON.parse(out);
      console.log('  （node fetch 失败，已改用 ' + label + ' 成功）');
      return j;
    } catch (e) { errors.push(label + ': ' + String(e.message).split('\n')[0].slice(0, 90)); }
  }
  throw new Error('所有方式都失败 → ' + errors.join(' | '));
}

// ---------------- 主流程 ----------------
(async () => {
  console.log('=== 武汉地铁票价查询页 · 快照刷新 ===');
  console.log('仓库: ' + REPO);

  // 1) 抓官方数据
  console.log('\n[1/5] 抓取官方线路 / 站点接口…');
  let lines, stations;
  try {
    const [lj, sj] = await Promise.all([fetchJson(LINES_API), fetchJson(STATIONS_API)]);
    lines = lj.data || [];
    stations = sj.data || [];
  } catch (e) {
    console.error('  抓取失败：' + e.message);
    console.error('  （官方接口临时不可用或本机/runner 网络受限，稍后重试）');
    process.exit(1);
  }

  const byLine = {};
  stations.forEach((s) => { (byLine[s.lineName] = byLine[s.lineName] || []).push(s.siteName); });
  Object.keys(byLine).forEach((k) => { byLine[k] = [...new Set(byLine[k])]; });
  const total = Object.values(byLine).reduce((a, b) => a + b.length, 0);
  const today = new Date().toISOString().slice(0, 10);
  console.log('  线路=' + lines.length + '  站点=' + total + '  快照日期=' + today);

  // 数据健全性检查（防止把残缺响应推上线）
  const problems = [];
  if (lines.length < 5) problems.push('线路数只有 ' + lines.length + ' 条（正常 13 条左右）');
  if (total < 200) problems.push('站点数只有 ' + total + ' 个（正常 350 个左右）');
  lines.forEach((l) => { if (!(byLine[l.lineName] || []).length) problems.push('线路「' + l.lineName + '」没有任何站点'); });
  if (problems.length) {
    console.log('\n  ⚠ 数据看起来不完整：');
    problems.forEach((p) => console.log('    - ' + p));
    if (!ALLOW_SUSPICIOUS) {
      console.error('  已中止发布。确认数据确实如此可加 --allow-suspicious 强制继续。');
      process.exit(1);
    }
    console.log('  已带 --allow-suspicious，继续。');
  }

  const snapshot = {
    snapshot: today,
    lines: lines.map((l) => ({ lineName: l.lineName, lineColor: l.lineColor })),
    byLine
  };
  const newJson = JSON.stringify(snapshot);

  // 2) 取线上页面并比对
  console.log('\n[2/5] 读取线上 index.html 并比对…');
  const cur = await gh('GET', '/contents/index.html?ref=main');
  if (!cur.ok) { console.error('  读取失败：http=' + cur.status + ' ' + cur.txt.slice(0, 200)); process.exit(1); }
  const liveHtml = Buffer.from(cur.j.content, 'base64').toString('utf8');
  if (process.env.CI) {
    console.log('  CI 环境：跳过本地备份（线上历史可在 GitHub 里回滚）');
  } else {
    fs.writeFileSync(path.join(__dirname, 'last-online-index.html'), liveHtml);
    console.log('  已备份线上页面到 last-online-index.html');
  }

  const m = liveHtml.match(/<script id="snapshot">window\.SNAPSHOT = ([\s\S]*?);<\/script>/);
  if (!m) { console.error('  线上页面里找不到 <script id="snapshot"> 快照块，页面结构可能已变，已中止。'); process.exit(1); }
  let oldSnap = null; try { oldSnap = JSON.parse(m[1]); } catch (e) {}
  if (!oldSnap || !oldSnap.byLine) { console.error('  线上快照解析失败，已中止。'); process.exit(1); }

  const oldTotal = Object.values(oldSnap.byLine).reduce((a, b) => a + b.length, 0);
  const oldLines = (oldSnap.lines || []).map((l) => l.lineName);
  const newLines = lines.map((l) => l.lineName);
  const addedLines = newLines.filter((x) => !oldLines.includes(x));
  const removedLines = oldLines.filter((x) => !newLines.includes(x));
  const oldNames = new Set(Object.values(oldSnap.byLine).flat());
  const newNames = new Set(Object.values(byLine).flat());
  const addedSt = [...newNames].filter((x) => !oldNames.has(x));
  const removedSt = [...oldNames].filter((x) => !newNames.has(x));
  const colorChanged = (oldSnap.lines || []).filter((l) => {
    const n = lines.find((x) => x.lineName === l.lineName);
    return n && n.lineColor !== l.lineColor;
  }).map((l) => l.lineName);

  console.log('  线上快照日期=' + oldSnap.snapshot + '（' + oldLines.length + ' 线 / ' + oldTotal + ' 站）');
  const changed = addedLines.length || removedLines.length || addedSt.length || removedSt.length || colorChanged.length;
  if (addedLines.length) console.log('  + 新增线路: ' + addedLines.join('、'));
  if (removedLines.length) console.log('  - 移除线路: ' + removedLines.join('、'));
  if (addedSt.length) console.log('  + 新增站点(' + addedSt.length + '): ' + addedSt.slice(0, 20).join('、') + (addedSt.length > 20 ? ' …' : ''));
  if (removedSt.length) console.log('  - 移除站点(' + removedSt.length + '): ' + removedSt.slice(0, 20).join('、') + (removedSt.length > 20 ? ' …' : ''));
  if (colorChanged.length) console.log('  ~ 线路色变化: ' + colorChanged.join('、'));

  if (!changed && !FORCE) { console.log('\n  官方数据与线上快照一致，无需更新。'); return; }
  if (CHECK_ONLY) { console.log('\n  --check 模式：只比对，不发布。'); return; }

  // 3) 确认
  if (!YES) {
    const a = await ask('\n确认发布到 ' + REPO + ' 的 main 分支？输入 y 继续：');
    if (a === null) { console.error('  非交互环境，请加 --yes 明确授权发布。'); process.exit(1); }
    if (a.toLowerCase() !== 'y' && a.toLowerCase() !== 'yes') { console.log('  已取消。'); return; }
  }

  // 4) 发布
  console.log('\n[3/5] 发布（只替换快照块，其余内容不动）…');
  const patched = liveHtml.replace(
    /<script id="snapshot">window\.SNAPSHOT = [\s\S]*?;<\/script>/,
    '<script id="snapshot">window.SNAPSHOT = ' + newJson + ';</script>'
  );
  if (patched === liveHtml) { console.error('  替换失败（未匹配到快照块），已中止。'); process.exit(1); }
  const put = await gh('PUT', '/contents/index.html', {
    message: 'Refresh line/station snapshot (' + today + ', ' + lines.length + ' lines / ' + total + ' stations)',
    content: Buffer.from(patched, 'utf8').toString('base64'),
    branch: 'main',
    sha: cur.j.sha
  });
  console.log('  http=' + put.status + (put.j && put.j.commit ? '  commit=' + put.j.commit.sha.slice(0, 12) : '  ' + put.txt.slice(0, 200)));
  if (!put.ok) process.exit(1);

  // 5) 等构建 + 验证
  console.log('\n[4/5] 等待 GitHub Pages 构建…');
  for (let i = 1; i <= 20; i++) {
    const g = await gh('GET', '/pages');
    const st = g.j && g.j.status ? g.j.status : '?';
    console.log('  [' + i + '] status=' + st);
    if (st === 'built') break;
    await sleep(6000);
  }

  console.log('\n[5/5] 线上验证…');
  try {
    const r = await fetch(PAGES_URL);
    const html = await r.text();
    const date = (html.match(/window\.SNAPSHOT = \{"snapshot":"([^"]+)"/) || [])[1] || '?';
    console.log('  ' + PAGES_URL + ' -> http=' + r.status + '  线上快照日期=' + date);
    console.log(date === today ? '  ✅ 更新已生效' : '  ⚠ 线上快照日期仍是 ' + date + '，可能 CDN 缓存，稍后刷新页面确认');
  } catch (e) {
    console.log('  验证请求失败：' + e.message + '（发布本身已成功）');
  }
  console.log('\n完成。');
})().catch((e) => { console.error('未预期错误：' + (e && e.stack || e)); process.exit(1); });
