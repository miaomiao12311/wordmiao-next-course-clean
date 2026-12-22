/**
 * 背单词进度 · 最简后端（零依赖，Node 自带模块）
 * 运行：node server.js   然后浏览器打开 http://localhost:8090/?sid=zhangsan
 *
 * 数据：data/progress.json —— 一个“档案柜”，每个 sid 一个“档案袋”
 * 接口：
 *   GET  /api/progress?sid=xxx   取某个学生的进度
 *   POST /api/progress           存某个学生的进度  body: {sid,name,state}
 *   GET  /api/students           老师查看：所有学生的进度汇总
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = process.env.PORT || 8090;
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'progress.json');
const STUDENTS_DIR = path.join(DATA_DIR, 'students');   // 一人一文件：students/<sid>.json
const INDEX_FILE = path.join(DATA_DIR, 'index.json');   // 老师端汇总（不含学词明细，体积很小）
const MAX_BODY = 2 * 1024 * 1024; // 单次上传最多 2MB

// 学号允许字母数字下划线短横线或中文（裸链接可用真实姓名当编号），防止奇怪字符/路径问题
const SID_RE = /^[A-Za-z0-9_\-一-龥]{1,64}$/;
const SECTIONS = ['tongjia', 'jiejin', 'tuozhan', 'custom'];

// ---------- 鉴权 ----------
// TEACHER_KEY：老师口令，访问 /api/students（全部学生名单）时必须带上
// APP_TOKEN  ：学生端令牌，页面自动携带，用于挡住外部脚本批量读/写进度
// 必须通过环境变量注入；未设置时服务器拒绝启动（防止用空密钥裸奔）
const TEACHER_KEY = process.env.TEACHER_KEY || '';
const APP_TOKEN = process.env.APP_TOKEN || '';
if (!TEACHER_KEY || !APP_TOKEN) {
  console.error('[启动失败] 必须设置环境变量 TEACHER_KEY 和 APP_TOKEN（例如 docker run -e TEACHER_KEY=xxx -e APP_TOKEN=yyy）');
  process.exit(1);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a == null ? '' : a), 'utf8');
  const y = Buffer.from(String(b == null ? '' : b), 'utf8');
  if (x.length !== y.length) return false;          // 长度不同直接判否，避免 timingSafeEqual 抛错
  return crypto.timingSafeEqual(x, y);
}
function teacherOK(req, url) {
  return safeEqual(req.headers['x-teacher-key'] || url.searchParams.get('key') || '', TEACHER_KEY);
}
function appOK(req, url, payload) {
  const k = req.headers['x-app-token'] || url.searchParams.get('k') || (payload && payload.k) || '';
  return safeEqual(k, APP_TOKEN);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8'
};
// 静态文件 gzip 结果缓存（key=文件路径, 值={etag, buf}），内容变化自动失效
const GZIP_CACHE = new Map();

// 只允许对外提供的静态资源类型；页面是自包含的（脚本都内联），不需要暴露任何 .js/.json。
// 否则 server.js(含密钥)、data/progress.json(全部学生数据)、Dockerfile 等会被直接下载。
const ALLOW_EXT = new Set(['.html', '.jpg', '.jpeg', '.png', '.svg', '.ico', '.css', '.webp', '.webmanifest']);

// ---------- 存储层 ----------
// 老方案：data/progress.json 一个文件装全部学生。全量已到 76MB / 1198 人，
// 每次保存都要把 76MB 全量 JSON.parse 再全量重写，高峰期内存暴涨、CPU 打满。
// 新方案：data/students/<sid>.json 一人一文件（中位数 9.5KB），单次读写只碰自己的档案；
// 老师端汇总用 data/index.json（约 250KB），不再扫全量。
// 启动时若还只有 progress.json，会自动拆分一次；拆分失败则继续走老的单文件模式。
function sharded() { return fs.existsSync(STUDENTS_DIR); }
function studentFile(sid) { return path.join(STUDENTS_DIR, sid + '.json'); }
function writeJSONAtomic(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  fs.renameSync(tmp, file);   // 先写临时文件再改名，避免写一半文件损坏
}
function readStudent(sid) {
  try { return JSON.parse(fs.readFileSync(studentFile(sid), 'utf8')); }
  catch (e) { return null; }
}
function writeStudent(sid, doc) {
  fs.mkdirSync(STUDENTS_DIR, { recursive: true });
  writeJSONAtomic(studentFile(sid), doc);
}
function summaryOf(doc) {
  const st = doc.state || {};
  const sec = {};
  let total = 0;
  SECTIONS.forEach(k => { sec[k] = countLearned(st, k); total += sec[k]; });
  return {
    sid: doc.sid, name: doc.name || '', profile: doc.profile || { name: '', regDate: '' },
    total, custom: Array.isArray(st.custom) ? st.custom.length : 0, sec,
    curSec: st.curSec || '', updatedAt: doc.updatedAt || 0
  };
}
function readIndex() {
  try {
    const j = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
    return (j && typeof j === 'object') ? j : {};
  } catch (e) { return {}; }
}
function upsertIndex(doc) {
  const idx = readIndex();
  idx[doc.sid] = summaryOf(doc);
  writeJSONAtomic(INDEX_FILE, idx);
}
function rebuildIndex() {
  const idx = {};
  let names = [];
  try { names = fs.readdirSync(STUDENTS_DIR); } catch (e) { return idx; }
  names.forEach(f => {
    if (!f.endsWith('.json')) return;
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(STUDENTS_DIR, f), 'utf8'));
      if (doc && doc.sid) idx[doc.sid] = summaryOf(doc);
    } catch (e) {}
  });
  try { writeJSONAtomic(INDEX_FILE, idx); } catch (e) {}
  return idx;
}
function migrateToShards() {
  if (sharded() || !fs.existsSync(DATA_FILE)) return false;
  const db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8') || '{}');
  const sids = Object.keys(db);
  for (const sid of sids) if (!SID_RE.test(sid)) throw new Error('非法 sid: ' + sid);
  const tmpDir = STUDENTS_DIR + '.migrating';
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  const idx = {};
  sids.forEach(sid => {
    fs.writeFileSync(path.join(tmpDir, sid + '.json'), JSON.stringify(db[sid]), 'utf8');
    idx[sid] = summaryOf(db[sid]);
  });
  fs.renameSync(tmpDir, STUDENTS_DIR);   // 目录级原子切换
  writeJSONAtomic(INDEX_FILE, idx);
  fs.renameSync(DATA_FILE, DATA_FILE + '.migrated');   // 老文件留作兜底，不再参与读写
  return true;
}

// 以下两个函数只服务老的单文件模式（data/students 不存在时才会走到）
function ensureDB() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!sharded() && !fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, '{}', 'utf8');
}
function readDB() {
  ensureDB();
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8') || '{}'); }
  catch (e) { return {}; }
}
function writeDB(db) {
  ensureDB();
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
}
function sendJSON(res, code, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(buf);
}
function countLearned(state, sec) {
  const words = state && state.sec && state.sec[sec] && state.sec[sec].words;
  if (!words) return 0;
  let n = 0;
  for (const k in words) if (words[k] && words[k].stage >= 0) n++;
  return n;
}
// 档案里全部已学词数（stage>=0）。词只增不减，正常保存的词数永远 >= 存档
function countAllLearned(state) {
  if (!state || typeof state !== 'object' || !state.sec) return 0;
  let n = 0;
  SECTIONS.forEach(k => { n += countLearned(state, k); });
  return n;
}

// ---------- 音标代理（服务端抓有道词典，绕过浏览器跨域） ----------
// 页面结构：<div class="per-phone"><span>英</span><span class="phonetic">/ hed /</span></div>
const PHO_RE_UK = /英[\s\S]{0,80}?class="phonetic"[^>]*>\s*\/\s*([^\/]+?)\s*\//;
const PHO_RE_US = /美[\s\S]{0,80}?class="phonetic"[^>]*>\s*\/\s*([^\/]+?)\s*\//;
const phoCache = new Map();
function fetchPhonetic(word) {
  return new Promise((resolve) => {
    const req = https.get({
      hostname: 'dict.youdao.com',
      path: '/result?word=' + encodeURIComponent(word) + '&lang=en',
      timeout: 5000,
      headers: {
        // 不带 UA 会被有道直接 500，伪装成普通浏览器请求
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9'
      }
    }, (r) => {
      let html = '';
      r.on('data', c => { html += c; if (html.length > 1500000) r.destroy(); });
      r.on('end', () => {
        const uk = (html.match(PHO_RE_UK) || [])[1];
        const us = (html.match(PHO_RE_US) || [])[1];
        resolve((uk || us) ? { uk: String(uk || us).trim(), us: String(us || uk).trim() } : null);
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

// 整句 TTS：百度翻译 gettts（HTTP 直出 MP3，须带浏览器 UA + Referer）
function fetchBaiduTTS(text) {
  return new Promise((resolve) => {
    const u = 'https://fanyi.baidu.com/gettts?lan=en&text=' + encodeURIComponent(text) + '&spd=3&source=web';
    const req = https.get(u, {
      timeout: 9000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': 'https://fanyi.baidu.com/'
      }
    }, (r) => {
      const chunks = [];
      let size = 0;
      r.on('data', c => { chunks.push(c); size += c.length; if (size > 3000000) r.destroy(); });
      r.on('end', () => {
        const buf = Buffer.concat(chunks);
        const ct = String(r.headers['content-type'] || '');
        if (r.statusCode !== 200 || buf.length < 1000 || !/audio|mpeg|octet/.test(ct)) return resolve(null);
        resolve(buf);
      });
      r.on('error', () => resolve(null));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

// 词典联想：抓有道 suggest JSON（须带浏览器UA，否则被拒）
function httpsGetJson(urlStr) {
  return new Promise((resolve) => {
    const req = https.get(urlStr, {
      timeout: 5000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'application/json,text/plain,*/*'
      }
    }, (r) => {
      let buf = '';
      r.on('data', c => { buf += c; if (buf.length > 500000) r.destroy(); });
      r.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { resolve(null); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = url.pathname;

  // ---------- API ----------
  if (route === '/api/progress' && req.method === 'GET') {
    if (!appOK(req, url)) return sendJSON(res, 401, { ok: false, error: '未授权' });
    const sid = (url.searchParams.get('sid') || '').trim();
    if (!SID_RE.test(sid)) return sendJSON(res, 400, { ok: false, error: '学号无效' });
    if (sharded()) return sendJSON(res, 200, readStudent(sid));
    const db = readDB();
    return sendJSON(res, 200, db[sid] || null);
  }

  if (route === '/api/progress' && req.method === 'POST') {
    let body = '';
    let tooBig = false;
    req.on('data', c => {
      body += c;
      if (body.length > MAX_BODY) { tooBig = true; req.destroy(); }
    });
    req.on('end', () => {
      if (tooBig) return sendJSON(res, 413, { ok: false, error: '数据过大' });
      let payload;
      try { payload = JSON.parse(body); } catch (e) { return sendJSON(res, 400, { ok: false, error: 'JSON 格式错误' }); }
      if (!appOK(req, url, payload)) return sendJSON(res, 401, { ok: false, error: '未授权' });
      const sid = (payload.sid || '').trim();
      if (!SID_RE.test(sid)) return sendJSON(res, 400, { ok: false, error: '学号无效' });
      if (!payload.state || typeof payload.state !== 'object' || !payload.state.sec)
        return sendJSON(res, 400, { ok: false, error: '缺少 state.sec' });

      // 分文件模式只读这个学生自己的档案；老模式仍是全量读
      const isShard = sharded();
      const db = isShard ? null : readDB();
      const prev = (isShard ? readStudent(sid) : db[sid]) || {};

      // 只保存“真正学过”的词(stage>=0)，未学的词(stage=-1)不入库，
      // 这样档案里只留学生实际背过的词，文件小、老师统计也干净。
      const cleanState = { curSec: '', simOffset: 0, streak: { n: 0, last: '' }, goal: 10, monthGoal: 300, monthStat: { month: '', done: 0 }, dayStat: { date: '', done: 0 }, history: [], custom: [], groups: [], sec: {} };
      if (Number.isFinite(+payload.state.simOffset)) cleanState.simOffset = +payload.state.simOffset;
      else if (prev.state && Number.isFinite(+prev.state.simOffset)) cleanState.simOffset = +prev.state.simOffset;
      if (payload.state && payload.state.streak && Number.isFinite(+payload.state.streak.n)) {
        cleanState.streak = { n: Math.max(0, Math.min(3650, +payload.state.streak.n)), last: String(payload.state.streak.last || '').slice(0, 10) };
      } else if (prev.state && prev.state.streak && Number.isFinite(+prev.state.streak.n)) {
        cleanState.streak = { n: prev.state.streak.n, last: prev.state.streak.last };
      }
      if (payload.state && Number.isFinite(+payload.state.goal) && +payload.state.goal >= 1 && +payload.state.goal <= 500) cleanState.goal = +payload.state.goal;
      else if (prev.state && Number.isFinite(+prev.state.goal) && +prev.state.goal >= 1 && +prev.state.goal <= 500) cleanState.goal = +prev.state.goal;
      if (payload.state && Number.isFinite(+payload.state.monthGoal) && +payload.state.monthGoal >= 1 && +payload.state.monthGoal <= 5000) cleanState.monthGoal = +payload.state.monthGoal;
      else if (prev.state && Number.isFinite(+prev.state.monthGoal) && +prev.state.monthGoal >= 1 && +prev.state.monthGoal <= 5000) cleanState.monthGoal = +prev.state.monthGoal;
      if (payload.state && payload.state.monthStat && payload.state.monthStat.month) {
        cleanState.monthStat = { month: String(payload.state.monthStat.month).slice(0, 7), done: Math.max(0, Math.min(50000, +payload.state.monthStat.done || 0)) };
      } else if (prev.state && prev.state.monthStat && prev.state.monthStat.month) {
        cleanState.monthStat = { month: prev.state.monthStat.month, done: prev.state.monthStat.done };
      }
      if (Array.isArray(payload.state.history)) {
        cleanState.history = payload.state.history.filter(h => h && typeof h.d === 'string' && Number.isFinite(+h.n))
          .map(h => ({ d: String(h.d).slice(0, 10), n: Math.max(0, Math.min(5000, +h.n)) })).slice(-400);
      } else if (prev.state && Array.isArray(prev.state.history)) {
        cleanState.history = prev.state.history.slice(-400);
      }
      if (payload.state && payload.state.dayStat && payload.state.dayStat.date) {
        cleanState.dayStat = { date: String(payload.state.dayStat.date).slice(0, 10), done: Math.max(0, Math.min(5000, +payload.state.dayStat.done || 0)) };
      } else if (prev.state && prev.state.dayStat && prev.state.dayStat.date) {
        cleanState.dayStat = { date: prev.state.dayStat.date, done: prev.state.dayStat.done };
      }
      // 我的生词：学生自己添加的词，清洗后原样保留（这是学生自建词库，丢了很难恢复）
      if (Array.isArray(payload.state.custom)) {
        cleanState.custom = payload.state.custom
          .filter(x => x && typeof x === 'object' && x.en)
          .map(x => ({
            en: String(x.en).slice(0, 60),
            uk: String(x.uk || '').slice(0, 40),
            us: String(x.us || '').slice(0, 40),
            zh: String(x.zh || '').slice(0, 80),
            pos: String(x.pos || '').slice(0, 20),
            addedAt: +x.addedAt || 0,
            group: String(x.group || '').slice(0, 20),
            sent: String(x.sent || '').slice(0, 300),
            src: String(x.src || '').slice(0, 60)
          }))
          .slice(0, 500);
      } else if (prev.state && Array.isArray(prev.state.custom)) {
        cleanState.custom = prev.state.custom.slice(0, 500);
      }
      // 生词本分组元数据（真题阅读/生词本分组），随 state 一起持久化
      if (Array.isArray(payload.state.groups)) {
        cleanState.groups = payload.state.groups
          .filter(g => g && typeof g === 'object' && g.id && g.name)
          .map(g => ({ id: String(g.id).slice(0, 20), name: String(g.name).slice(0, 20) }))
          .slice(0, 12);
      } else if (prev.state && Array.isArray(prev.state.groups)) {
        cleanState.groups = prev.state.groups.slice(0, 12);
      }
      // 通假词汇当前所选课（12节课拆分），0=未选（显示选课页）
      if (Number.isFinite(+payload.state.tjLesson)) cleanState.tjLesson = Math.max(0, Math.min(12, +payload.state.tjLesson));
      else if (prev.state && Number.isFinite(+prev.state.tjLesson)) cleanState.tjLesson = +prev.state.tjLesson;
      // 考试进阶词汇当前所选课（27节课拆分），0=未选（显示选课页）
      if (Number.isFinite(+payload.state.jjLesson)) cleanState.jjLesson = Math.max(0, Math.min(27, +payload.state.jjLesson));
      else if (prev.state && Number.isFinite(+prev.state.jjLesson)) cleanState.jjLesson = +prev.state.jjLesson;
      // 高级词汇拓展当前所选课（9节课拆分），0=未选（显示选课页）
      if (Number.isFinite(+payload.state.tzLesson)) cleanState.tzLesson = Math.max(0, Math.min(9, +payload.state.tzLesson));
      else if (prev.state && Number.isFinite(+prev.state.tzLesson)) cleanState.tzLesson = +prev.state.tzLesson;
      if (SECTIONS.indexOf(payload.state.curSec) >= 0) cleanState.curSec = payload.state.curSec;
      SECTIONS.forEach(k => {
        const wordsIn = (payload.state.sec && payload.state.sec[k] && payload.state.sec[k].words) || {};
        const kept = {};
        Object.keys(wordsIn).forEach(en => {
          const p = wordsIn[en];
          if (p && Number.isFinite(+p.stage) && +p.stage >= 0) {
            kept[en] = {
              stage: +p.stage,
              nextAt: +p.nextAt || 0,
              learnedAt: +p.learnedAt || 0,
              lastReviewAt: +p.lastReviewAt || 0,
              reviewsDone: +p.reviewsDone || 0,
              right: +p.right || 0,
              wrong: +p.wrong || 0,
              mastered: p.mastered === true
            };
          }
        });
        cleanState.sec[k] = { words: kept };
      });
      if (!cleanState.curSec) cleanState.curSec = prev.state && prev.state.curSec || 'tongjia';

      // ---------- 防覆盖保护 ----------
      // 背景：学生在新设备/新环境打开时若云端进度没加载成功，本地从零学几个词后保存，
      // 会把服务器上的完整档案整体覆盖掉（2026-10-19 巩喜杰：61KB/19天进度 被 10个新词覆盖）。
      // 词的 stage 只增不减，正常保存的已学词数一定 >= 存档；一旦缩水即为异常，走逐词合并：
      // 存档词全部保留，上传的新词/更高的复习进度并入，统计只增不减。
      const prevLearned = countAllLearned(prev.state);
      const inLearned = countAllLearned(cleanState);
      let merged = false;
      if (prevLearned > 0 && inLearned < prevLearned) {
        merged = true;
        SECTIONS.forEach(k => {
          const pw = (prev.state && prev.state.sec && prev.state.sec[k] && prev.state.sec[k].words) || {};
          const iw = (cleanState.sec[k] && cleanState.sec[k].words) || {};
          const out = Object.assign({}, pw);
          Object.keys(iw).forEach(en => {
            const a = out[en], b = iw[en];
            if (!a) { out[en] = b; return; }
            if (+b.stage > +a.stage) out[en] = b;
            else if (+b.stage === +a.stage && (+b.lastReviewAt || 0) > (+a.lastReviewAt || 0)) out[en] = b;
          });
          cleanState.sec[k] = { words: out };
        });
        const hmap = {};
        const putH = arr => (arr || []).forEach(h => { if (h && h.d) { const n = +h.n || 0; if (!(h.d in hmap) || n > hmap[h.d]) hmap[h.d] = n; } });
        putH(prev.state && prev.state.history);
        putH(cleanState.history);
        cleanState.history = Object.keys(hmap).sort().map(d => ({ d, n: hmap[d] })).slice(-400);
        const pv = prev.state || {};
        if (pv.streak && +pv.streak.n > +cleanState.streak.n) cleanState.streak = { n: +pv.streak.n, last: String(pv.streak.last || '') };
        if (pv.monthStat && pv.monthStat.month === cleanState.monthStat.month && +pv.monthStat.done > +cleanState.monthStat.done) cleanState.monthStat = { month: cleanState.monthStat.month, done: +pv.monthStat.done };
        if (pv.dayStat && pv.dayStat.date === cleanState.dayStat.date && +pv.dayStat.done > +cleanState.dayStat.done) cleanState.dayStat = { date: cleanState.dayStat.date, done: +pv.dayStat.done };
        // 生词本：缩水时按 en 并集合并——存档词全保留（含真题阅读收集的分组/原句/出处），
        // 同词以上传侧为准、空缺字段回填存档值（兼容旧缓存页面上传的缺新字段词条）
        const cmap = {};
        (Array.isArray(pv.custom) ? pv.custom : []).forEach(x => { if (x && x.en) cmap[x.en] = x; });
        (cleanState.custom || []).forEach(x => {
          if (!(x && x.en)) return;
          const p = cmap[x.en] || {};
          cmap[x.en] = {
            en: x.en,
            uk: x.uk || p.uk || '', us: x.us || p.us || '',
            zh: x.zh || p.zh || '', pos: x.pos || p.pos || '',
            addedAt: x.addedAt || p.addedAt || 0,
            group: x.group || p.group || '',
            sent: x.sent || p.sent || '', src: x.src || p.src || ''
          };
        });
        cleanState.custom = Object.keys(cmap).map(en => cmap[en]).slice(0, 500);
      }

      // 专属身份卡：姓名 + 英语课报名时间（软门槛，不做校验，只留档）
      // 独立于 state 存放，不动学生进度结构；本次没带就用上次的
      const pIn = (payload.profile && typeof payload.profile === 'object') ? payload.profile : null;
      const prevProf = (prev.profile && typeof prev.profile === 'object') ? prev.profile : {};
      const pickStr = (k, max) => {
        const v = (pIn && pIn[k] != null && String(pIn[k]).trim() !== '') ? pIn[k] : prevProf[k];
        return String(v == null ? '' : v).slice(0, max);
      };
      const profName = pickStr('name', 30);
      const digits11 = (s) => String(s || '').replace(/\D/g, '').slice(0, 11);
      const profPhone = digits11(pickStr('phone', 20)) || digits11(prevProf.phone);
      const regRaw = pickStr('regDate', 10);
      const validDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? String(s) : '';
      const profDate = validDate(regRaw) || validDate(prevProf.regDate);

      const doc = {
        sid,
        name: String(payload.name || prev.name || '').slice(0, 30),
        profile: { name: profName, phone: profPhone, regDate: profDate, updatedAt: pIn ? Date.now() : (prevProf.updatedAt || 0) },
        state: cleanState,
        updatedAt: Date.now()
      };
      try {
        if (isShard) { writeStudent(sid, doc); upsertIndex(doc); }
        else { db[sid] = doc; writeDB(db); }
      } catch (e) { return sendJSON(res, 500, { ok: false, error: '写入失败' }); }
      return sendJSON(res, 200, { ok: true, updatedAt: doc.updatedAt, merged });
    });
    return;
  }

  if (route === '/api/students' && req.method === 'GET') {
    if (!teacherOK(req, url)) return sendJSON(res, 401, { ok: false, error: '需要老师口令' });
    if (sharded()) {
      let idx = readIndex();
      if (!Object.keys(idx).length) idx = rebuildIndex();   // index 丢了就现场重建
      const list = Object.values(idx).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return sendJSON(res, 200, { ok: true, students: list });
    }
    const db = readDB();
    const list = Object.keys(db).map(sid => {
      const doc = db[sid];
      const st = doc.state || {};
      const sec = {};
      let total = 0;
      SECTIONS.forEach(k => { sec[k] = countLearned(st, k); total += sec[k]; });
      const customN = Array.isArray(st.custom) ? st.custom.length : 0;   // 我的生词：自建词库条数
      return { sid, name: doc.name || '', profile: doc.profile || { name: '', regDate: '' }, total, custom: customN, sec, curSec: st.curSec || '', updatedAt: doc.updatedAt || 0 };
    }).sort((a, b) => b.updatedAt - a.updatedAt);
    return sendJSON(res, 200, { ok: true, students: list });
  }

  if (route === '/api/dict/search' && req.method === 'GET') {
    if (!appOK(req, url)) return sendJSON(res, 401, { ok: false, error: '未授权' });
    const q = (url.searchParams.get('w') || '').trim();
    if (!/^[A-Za-z][A-Za-z .'\-]{0,60}$/.test(q)) return sendJSON(res, 200, { ok: true, items: [] });
    // 有道suggest返回格式：data.entries=[{entry:"abandon", explain:"v. 抛弃，遗弃..."}]
    const su = 'https://dict.youdao.com/suggest?num=8&ver=3.0&doctype=json&le=eng&q=' + encodeURIComponent(q);
    httpsGetJson(su).then(j => {
      const arr = (j && j.data && Array.isArray(j.data.entries)) ? j.data.entries : [];
      const items = arr
        .map(x => ({ w: String((x && x.entry) || '').trim(), tr: String((x && x.explain) || '').trim() }))
        .filter(x => x.w && /^[A-Za-z][A-Za-z .'\-]{0,60}$/.test(x.w))
        .slice(0, 8);
      sendJSON(res, 200, { ok: true, items });
    });
    return;
  }

  if (route === '/api/phonetic' && req.method === 'GET') {
    if (!appOK(req, url)) return sendJSON(res, 401, { ok: false, error: '未授权' });
    const w = (url.searchParams.get('w') || '').trim();
    if (!/^[A-Za-z][A-Za-z .'\-]{0,60}$/.test(w)) return sendJSON(res, 400, { ok: false, error: '单词无效' });
    const key = w.toLowerCase();
    if (phoCache.has(key)) return sendJSON(res, 200, Object.assign({ ok: true }, phoCache.get(key)));
    fetchPhonetic(w).then(p => {
      if (p) {
        if (phoCache.size > 5000) phoCache.clear();
        phoCache.set(key, p);
        return sendJSON(res, 200, Object.assign({ ok: true }, p));
      }
      sendJSON(res, 200, { ok: false, error: '未查到音标' });
    });
    return;
  }

  // ---------- 整句 TTS 代理 ----------
  // 有道 dictvoice 的整句合成已大面积 500("returned null audio"，仅单词和少量缓存名句可用)，
  // 整句朗读改走百度翻译 gettts（HTTP 直出 MP3，无需密钥），带磁盘缓存（data 在卷内，重启不丢）。
  if (route === '/api/tts' && req.method === 'GET') {
    if (!appOK(req, url)) return sendJSON(res, 401, { ok: false, error: '未授权' });
    const text = (url.searchParams.get('text') || '').replace(/[\r\n\t]+/g, ' ').trim();
    if (!text || text.length > 300) return sendJSON(res, 400, { ok: false, error: '文本无效' });
    const cacheFile = path.join(DATA_DIR, 'tts-cache', crypto.createHash('sha1').update('en|' + text).digest('hex') + '.mp3');
    const serveAudio = (buf) => {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' });
      res.end(buf);
    };
    fs.promises.readFile(cacheFile).then(serveAudio).catch(() => {
      fetchBaiduTTS(text).then(buf => {
        if (!buf) return sendJSON(res, 502, { ok: false, error: '合成失败' });
        fs.promises.mkdir(path.dirname(cacheFile), { recursive: true })
          .then(() => fs.promises.writeFile(cacheFile, buf))
          .catch(() => {});
        serveAudio(buf);
      });
    });
    return;
  }

  // ---------- 静态文件（页面）----------
  let rel = decodeURIComponent(route.split('?')[0]);
  if (rel === '/') rel = '/index.html';
  const filePath = path.join(ROOT, path.normalize(rel));
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); return res.end('Forbidden'); }
  if (!ALLOW_EXT.has(path.extname(filePath).toLowerCase())) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Not Found');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404 Not Found'); }
    // ETag 协商缓存：内容没变回 304（近乎零流量秒开），文件一更新自动拉新；gzip 把 1.7MB 页面压到约 1/3，弱网加载不再卡死
    const etag = '"' + crypto.createHash('md5').update(data).digest('hex') + '"';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
      return res.end();
    }
    const head = { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: etag };
    const ext = path.extname(filePath).toLowerCase();
    if ((ext === '.html' || ext === '.css' || ext === '.svg') && data.length > 1024
        && String(req.headers['accept-encoding'] || '').indexOf('gzip') >= 0) {
      const hit = GZIP_CACHE.get(filePath);
      const gz = (hit && hit.etag === etag) ? hit.buf : zlib.gzipSync(data, { level: 8 });
      if (!hit || hit.etag !== etag) { if (GZIP_CACHE.size < 8) GZIP_CACHE.set(filePath, { etag, buf: gz }); }
      head['Content-Encoding'] = 'gzip';
      res.writeHead(200, head);
      return res.end(gz);
    }
    res.writeHead(200, head);
    res.end(data);
  });
});

const HOST = process.env.HOST || '127.0.0.1';
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log('');
    console.log('  端口 ' + PORT + ' 已被占用：说明已经有一个背单词服务器在运行了。');
    console.log('  直接在浏览器打开 http://' + HOST + ':' + PORT + '/teacher.html 即可，无需重复启动。');
    console.log('  如果打不开，请在任务栏找到之前的黑色服务器窗口关掉，或重启电脑后再双击启动。');
    console.log('');
    process.exit(1);
  }
  console.error('服务器出错：', e);
  process.exit(1);
});

// 启动前做一次数据拆分（幂等：已有 data/students 就跳过）
if (!sharded()) {
  try {
    if (migrateToShards()) console.log('  数据已拆分：progress.json -> data/students/（原文件保留为 .migrated）');
  } catch (e) {
    console.error('  数据拆分失败，继续使用单文件模式：', e.message);
  }
}

server.listen(PORT, HOST, () => {
  console.log('==============================================');
  console.log('  背单词进度服务器已启动（这个窗口不要关）');
  console.log('  学生(测试): http://' + HOST + ':' + PORT + '/?sid=zhangsan');
  console.log('  另一个学生: http://' + HOST + ':' + PORT + '/?sid=lisi');
  console.log('  老师查看:   http://' + HOST + ':' + PORT + '/teacher.html');
  console.log('  数据存储:   ' + (sharded() ? STUDENTS_DIR + '（一人一文件）' : DATA_FILE + '（单文件）'));
  console.log('  停止方法:   直接关掉这个黑色窗口');
  console.log('==============================================');
  // 由 bat 启动时，等服务器真正起来后再自动打开浏览器，避免“打不开”
  // 优先用系统自带的 Edge / Chrome（某些国产浏览器的云加速会拦截 127.0.0.1）
  if (process.env.OPEN_BROWSER === '1') {
    const url = 'http://' + HOST + ':' + PORT + '/teacher.html';
    const cp = require('child_process');
    const candidates = [
      process.env['ProgramFiles(x86)'] + '\\Microsoft\\Edge\\Application\\msedge.exe',
      process.env.ProgramFiles + '\\Microsoft\\Edge\\Application\\msedge.exe',
      process.env.ProgramFiles + '\\Google\\Chrome\\Application\\chrome.exe',
      process.env['ProgramFiles(x86)'] + '\\Google\\Chrome\\Application\\chrome.exe'
    ];
    const fs2 = require('fs');
    const browser = candidates.find(p => p && fs2.existsSync(p));
    let opened = false;
    if (browser) {
      try { cp.spawn(browser, [url], { detached: true, stdio: 'ignore' }).unref(); opened = true; } catch (e) {}
    }
    if (!opened) {
      try { cp.spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref(); } catch (e) {}
    }
  }
});
