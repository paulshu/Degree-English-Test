/* 全局状态、接口封装、进度与记忆算法、工具函数 */
const EXAM_DATE = '2026-10-18'; // 预计考试日（10月），可在「设置」调整

// ---------- DOM 小工具 ----------
const $ = (sel, root = document) => root.querySelector(sel);
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k === 'html') n.innerHTML = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) n.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) n.append(k.nodeType ? k : document.createTextNode(k));
  return n;
}
// 朗读英文（系统语音合成）
let _enVoice = null;
function pickVoice() {
  const vs = speechSynthesis.getVoices();
  _enVoice = vs.find(v => /en[-_]US/i.test(v.lang) && /Samantha|Alex|Daniel|Karen/i.test(v.name))
    || vs.find(v => /en[-_]US/i.test(v.lang)) || vs.find(v => /^en/i.test(v.lang)) || null;
}
if ('speechSynthesis' in window) { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; }
function speak(text) {
  if (!('speechSynthesis' in window)) return;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-US'; u.rate = 0.9;
    if (_enVoice) u.voice = _enVoice;
    speechSynthesis.speak(u);
  } catch (e) { }
}

let toastT;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2200);
}

// ---------- 接口 ----------
async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
  return r.json();
}
async function postJSON(url, body) {
  const r = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.detail || data.error || r.statusText);
  return data;
}

// ---------- 认证 ----------
let ME = null; // {name, username, role}
async function authMe() { const r = await getJSON('/api/auth/me').catch(() => ({})); ME = r && r.username ? r : null; return ME; }
async function authLogin(username, password) { ME = await postJSON('/api/auth/login', { username, password }); return ME; }
async function authRegister(username, name, password) { ME = await postJSON('/api/auth/register', { username, name, password }); return ME; }
async function authLogout() { await postJSON('/api/auth/logout', {}).catch(() => {}); ME = null; }

// ---------- 进度（本地 + 后端持久化，按用户隔离） ----------
const Progress = {
  data: { vocab: {}, wrong: [], history: [], daily: {}, examDate: EXAM_DATE },
  async load() {
    const d = await getJSON('/api/progress').catch(() => ({}));
    this.data = Object.assign({ vocab: {}, wrong: [], history: [], daily: {}, examDate: EXAM_DATE }, d);
    return this.data;
  },
  _t: null,
  save() {
    clearTimeout(this._t);
    this._t = setTimeout(() => postJSON('/api/progress', this.data).catch(() => {}), 400);
  },
};

// ---------- 间隔重复（SM-2 遗忘曲线，自适应难度系数 EF） ----------
const DAY = 86400000;
const OLD_BOX = [0, 1, 2, 4, 7, 15]; // 兼容旧 Leitner 卡迁移
function srsCard(word) {
  let c = Progress.data.vocab[word];
  if (!c) { c = Progress.data.vocab[word] = { ef: 2.5, reps: 0, interval: 0, due: 0, seen: 0, lapses: 0 }; }
  else if (c.ef === undefined) { // 旧卡迁移到 SM-2
    c.ef = 2.5; c.reps = c.box > 0 ? c.box : 0; c.interval = OLD_BOX[c.box] || 0; c.lapses = c.wrong || 0;
  }
  return c;
}
function cardInterval(c) { return c.interval !== undefined ? c.interval : (OLD_BOX[c.box] || 0); }
// 计算某评分会得到的下次间隔（天），不改卡片，用于按钮预览
function srsPeekInterval(word, quality) {
  const c = Progress.data.vocab[word] || { ef: 2.5, reps: 0, interval: 0 };
  if (quality < 3) return 0;
  const reps = (c.reps || 0) + 1;
  let iv = reps === 1 ? 1 : reps === 2 ? 3 : Math.round((c.interval || 1) * (c.ef || 2.5));
  return Math.max(1, iv);
}
// quality: 1=不认识 3=模糊 5=认识
function srsReview(word, quality) {
  const c = srsCard(word); c.seen++;
  if (quality < 3) {
    c.reps = 0; c.interval = 0; c.lapses = (c.lapses || 0) + 1; // 遗忘→重新学习
  } else {
    c.reps++;
    c.interval = c.reps === 1 ? 1 : c.reps === 2 ? 3 : Math.round(c.interval * c.ef);
    c.interval = Math.max(1, c.interval);
    c.ef = Math.max(1.3, c.ef + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02)));
  }
  c.due = Date.now() + c.interval * DAY;
  bumpDaily('vocab');
  Progress.save();
  return c.interval;
}
function dueWords(vocab) {
  const now = Date.now();
  return vocab.filter(w => { const c = Progress.data.vocab[w.word]; return c && (c.seen || 0) > 0 && c.due <= now; });
}
function newWords(vocab, limit) {
  return vocab.filter(w => !Progress.data.vocab[w.word]).slice(0, limit);
}
// 未来 days 天内将到期的卡片数
function dueForecast(vocab, days) {
  const lim = Date.now() + days * DAY;
  return vocab.filter(w => { const c = Progress.data.vocab[w.word]; return c && (c.seen || 0) > 0 && c.due > Date.now() && c.due <= lim; }).length;
}
function fmtInterval(d) {
  if (d < 1) return '稍后';
  if (d < 30) return d + ' 天';
  if (d < 365) return Math.round(d / 30) + ' 个月';
  return (d / 365).toFixed(1) + ' 年';
}

// ---------- 错题本 ----------
function addWrong(item) {
  const w = Progress.data.wrong;
  // 用 stem/zh 去重，避免重复堆积
  const key = item.q.stem || item.q.zh || JSON.stringify(item.q).slice(0, 60);
  const i = w.findIndex(x => (x.q.stem || x.q.zh || JSON.stringify(x.q).slice(0, 60)) === key);
  if (i >= 0) w.splice(i, 1);
  w.unshift({ ...item, ts: Date.now() });
  if (w.length > 300) w.length = 300;
  Progress.save();
}
function removeWrong(idx) { Progress.data.wrong.splice(idx, 1); Progress.save(); }

// ---------- 通用 ----------
const LETTERS = ['A', 'B', 'C', 'D', 'E'];
function answerIndex(ans) { return typeof ans === 'string' ? LETTERS.indexOf(ans.trim().toUpperCase()) : ans; }
function shuffle(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0;[a[i], a[j]] = [a[j], a[i]]; } return a; }
function daysLeft() {
  const d = (new Date(Progress.data.examDate || EXAM_DATE) - new Date()) / DAY;
  return Math.max(0, Math.ceil(d));
}
function fmtTime(s) { const m = (s / 60) | 0; return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; }

// ---------- 每日打卡 ----------
const DAILY_GOAL_SEC = 30 * 60; // 每日目标 30 分钟
function todayKey(d = new Date()) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function getToday() {
  const k = todayKey();
  return Progress.data.daily[k] || (Progress.data.daily[k] = { seconds: 0, tasks: {}, done: false });
}
function addStudySeconds(n) { getToday().seconds += n; Progress.save(); }
function markTask(id, ok = true) {
  const t = getToday(); t.tasks[id] = ok; Progress.save();
}
// 任意练习自动计入当日打卡任务（单项练习也累加，达标即完成）
const DAILY_TARGET = { vocab: 15, grammar: 10, comp: 4, trans: 2 };
const DAILY_LABEL = { vocab: '背单词', grammar: '语法', comp: '完形/阅读', trans: '汉译英' };
function dailyCount(id) { const t = getToday(); return (t.counts && t.counts[id]) || 0; }
function bumpDaily(id) {
  const t = getToday(); t.counts = t.counts || {};
  t.counts[id] = (t.counts[id] || 0) + 1;
  if (!t.tasks[id] && t.counts[id] >= (DAILY_TARGET[id] || 1)) {
    t.tasks[id] = true;
    if (typeof toast === 'function') toast('打卡：' + DAILY_LABEL[id] + ' 已完成 ✓');
  }
  Progress.save();
}
// 连续打卡天数（以今天或昨天为结尾向前数 done 的天数）
function computeStreak() {
  const daily = Progress.data.daily; let streak = 0;
  let d = new Date();
  if (!(daily[todayKey(d)] && daily[todayKey(d)].done)) d.setDate(d.getDate() - 1); // 今天没完成就从昨天起算
  while (daily[todayKey(d)] && daily[todayKey(d)].done) { streak++; d.setDate(d.getDate() - 1); }
  return streak;
}
