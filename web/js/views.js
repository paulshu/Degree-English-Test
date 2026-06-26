/* 所有页面视图。每个函数返回一个 DOM 节点，由 app.js 挂载。 */
const Cache = {};
async function cached(key, url) { return Cache[key] || (Cache[key] = await getJSON(url)); }

let CONFIG = { daily_new_words: 20, model: 'deepseek-chat', api_key: false };

/* ============ 可复用：单选题卡 ============ */
function mcqCard(q, { instant = true, onAnswer } = {}) {
  const ansIdx = answerIndex(q.answer);
  const wrap = el('div', { class: 'card' });
  if (q.source || q.tag) wrap.append(el('div', { class: 'row', style: 'margin-bottom:8px' },
    q.tag ? el('span', { class: 'pill tag' }, q.tag) : null,
    q.source ? el('span', { class: 'pill' }, q.source) : null));
  wrap.append(el('div', { class: 'stem', html: formatStem(q.stem) }));
  const opts = q.options.map((o, i) => el('button', {
    class: 'opt', onclick: () => choose(i),
  }, el('span', { class: 'lab' }, LETTERS[i]), o));
  opts.forEach(o => wrap.append(o));
  const exBox = el('div');
  wrap.append(exBox);
  let answered = false;
  function choose(i) {
    if (answered) return;
    answered = true;
    const correct = i === ansIdx;
    if (instant) {
      opts.forEach((o, j) => { o.disabled = true; if (j === ansIdx) o.classList.add('correct'); });
      if (!correct) opts[i].classList.add('wrong');
      const head = correct ? '✓ 正确。' : '✗ 正确答案 ' + LETTERS[ansIdx] + '。';
      const exDiv = el('div', { class: 'explain ' + (correct ? 'ok' : 'no') }, head + (q.explanation ? ' ' + q.explanation : ''));
      exBox.append(exDiv);
      if (!q.explanation) exBox.append(explainButton(q, exDiv, head));
    } else {
      opts.forEach((o, j) => { o.disabled = true; if (j === i) o.classList.add('correct'); });
    }
    onAnswer && onAnswer(correct, i);
  }
  return wrap;
}
function escapeHTML(s) { return (s || '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }
// 题干里的下划线渲染成清晰填空横线（兼容单/多空、无空格情形）
function formatStem(s) { return escapeHTML(s).replace(/_+/g, '<span class="blank"></span>'); }
// 无解析时的「AI 讲解」按钮：按需用 DeepSeek 生成并缓存到题上
function explainButton(q, exDiv, head) {
  const btn = el('button', { class: 'btn ghost', style: 'margin-top:8px', onclick: run }, '🤖 AI 讲解');
  async function run() {
    if (!CONFIG.api_key) return toast('需管理员先配置 DeepSeek 才能 AI 讲解');
    btn.disabled = true; btn.textContent = '讲解生成中…';
    try {
      const r = await postJSON('/api/explain', { stem: q.stem, options: q.options, answer: q.answer });
      q.explanation = r.explanation || r.raw || '（暂无）';
      exDiv.textContent = head + ' ' + q.explanation;
      btn.remove();
    } catch (e) { btn.disabled = false; btn.textContent = '🤖 AI 讲解'; toast('讲解失败：' + e.message); }
  }
  return btn;
}

/* ============ 总览 ============ */
const Views = {};
Views.overview = async () => {
  const root = el('div');
  const [vocab] = await Promise.all([cached('vocab', '/api/vocab')]);
  const v = Progress.data.vocab;
  const mastered = Object.values(v).filter(c => cardInterval(c) >= 21).length;
  const learning = Object.values(v).filter(c => (c.seen || 0) > 0 && cardInterval(c) < 21).length;
  const due = dueWords(vocab).length;
  const newToday = newWords(vocab, CONFIG.daily_new_words).length;
  const lastMock = [...Progress.data.history].reverse().find(h => h.type === 'mock');

  root.append(
    el('h1', {}, '备考总览'),
    el('p', { class: 'sub' }, `距考试约 ${daysLeft()} 天 · 目标：通过深大学位英语机考（满分100）`),
    el('div', { class: 'grid cards' },
      stat('🔥 连续打卡', computeStreak(), '天'),
      stat('已掌握单词', mastered, `/ ${vocab.length}`),
      stat('学习中', learning, ''),
      stat('今日待复习', due + newToday, due ? `含${due}复习` : '新词'),
      stat('错题本', Progress.data.wrong.length, '题'),
      stat('上次模考', lastMock ? lastMock.score : '—', lastMock ? '分' : ''),
    ),
    el('h2', {}, '开始练习'),
    el('div', { class: 'grid cards' },
      tile('🎯', '每日打卡', '30 分钟组合练习，保持连续', 'daily'),
      tile('📚', '背单词', '间隔重复，每天巩固高频词', 'vocab'),
      tile('✍️', '分项刷题', '语法 / 完形 / 阅读，即时解析', 'drill'),
      tile('🈶', '汉译英', 'AI 逐句批改 + 标准译文', 'translate'),
      tile('📝', '短文写作', 'AI 打分 + 范文（你的弱项）', 'writing'),
      tile('⏱️', '全真模拟考', '计时整卷，自动判分', 'exam'),
      tile('🔁', '错题本', '重做做错过的题', 'review'),
    ),
  );
  return root;
};
function stat(k, v, sub) {
  return el('div', { class: 'card' }, el('div', { class: 'k' }, k),
    el('div', { class: 'v' }, String(v), sub ? el('small', {}, ' ' + sub) : null));
}
function tile(ico, h, p, route) {
  return el('div', { class: 'card click tile', onclick: () => go(route) },
    el('div', { class: 'tile-ico' }, ico), el('h3', {}, h), el('p', {}, p));
}

/* ============ 每日打卡 ============ */
const DAILY_PLAN = [
  { id: 'vocab', ico: '📚', title: '背单词', desc: '今日新词 + 到期复习' },
  { id: 'grammar', ico: '✍️', title: '语法 10 题', desc: '你的弱项，重点练', n: 10 },
  { id: 'comp', ico: '📖', title: '完形 / 阅读 1 篇', desc: '保持阅读手感' },
  { id: 'trans', ico: '🈶', title: '汉译英 2 句', desc: 'AI 批改纠错', n: 2 },
];
let _dailyTimer = null;
function stopDailyTimer() { if (_dailyTimer) { clearInterval(_dailyTimer); _dailyTimer = null; } }

Views.daily = async () => {
  await Promise.all([cached('vocab', '/api/vocab'), cached('drill_grammar', '/api/drill/grammar')]);
  const root = el('div');
  const panel = el('div');
  // 计时：在打卡页停留且页面可见时累计学习时长
  stopDailyTimer();
  const bar = el('span'), timeLabel = el('span', { class: 'hint' });
  _dailyTimer = setInterval(() => {
    if (document.hidden) return;
    addStudySeconds(1);
    updateTime();
  }, 1000);
  function updateTime() {
    const s = getToday().seconds;
    bar.style.width = Math.min(100, s / DAILY_GOAL_SEC * 100) + '%';
    timeLabel.textContent = `今日已练 ${fmtTime(s)} / 目标 30:00` + (s >= DAILY_GOAL_SEC ? ' ✓ 达标' : '');
  }

  function renderChecklist() {
    const t = getToday();
    const doneCount = DAILY_PLAN.filter(p => t.tasks[p.id]).length;
    const allDone = doneCount === DAILY_PLAN.length;
    if (allDone && !t.done) { t.done = true; Progress.save(); }
    const streak = computeStreak();
    panel.replaceChildren(
      el('div', { class: 'row' },
        el('h1', {}, '每日打卡'), el('span', { class: 'spacer' }),
        el('span', { class: 'streak' }, '🔥 连续 ', el('b', {}, String(streak)), ' 天')),
      el('p', { class: 'sub' }, `${todayKey()} · 完成 ${doneCount} / ${DAILY_PLAN.length} 项`),
      el('div', { class: 'progressbar' }, bar), timeLabel,
      allDone ? el('div', { class: 'explain ok', style: 'margin:16px 0;font-size:15px' },
        '🎉 今日打卡完成！坚持就是胜利。' + (getToday().seconds < DAILY_GOAL_SEC ? ' 想多练可继续，时长还没满 30 分钟。' : '')) : el('span'),
      el('div', { class: 'grid', style: 'margin-top:16px' },
        ...DAILY_PLAN.map(p => taskCard(p, !!t.tasks[p.id]))),
    );
    updateTime();
  }
  function taskCard(p, done) {
    const cnt = dailyCount(p.id), tgt = DAILY_TARGET[p.id];
    const status = done ? '已完成' : (cnt > 0 ? `${cnt}/${tgt} ›` : '去练习 ›');
    return el('div', { class: 'card click daily-task' + (done ? ' done' : ''), onclick: () => startTask(p) },
      el('div', { class: 'row' },
        el('span', { class: 'tile-ico' }, done ? '✅' : p.ico),
        el('div', {}, el('h3', { style: 'margin:0' }, p.title), el('p', { style: 'margin:0;color:var(--muted);font-size:13px' }, p.desc)),
        el('span', { class: 'spacer' }),
        el('span', { class: 'pill' + (done ? '' : ' tag') }, status)));
  }
  function startTask(p) {
    const back = () => renderChecklist();
    if (p.id === 'vocab') runDailyVocab(panel, back);
    else if (p.id === 'grammar') runDailyMCQ(panel, p.n, back, p.title);
    else if (p.id === 'comp') runDailyComp(panel, back);
    else if (p.id === 'trans') runDailyTrans(panel, p.n, back);
  }
  root.append(panel);
  renderChecklist();
  return root;
};

function dailyHeader(title, onBack) {
  return el('div', { class: 'row', style: 'margin-bottom:6px' },
    el('h1', {}, title), el('span', { class: 'spacer' }),
    el('button', { class: 'btn subtle', onclick: onBack }, '返回打卡'));
}

function runDailyVocab(panel, onExit) {
  const vocab = Cache.vocab || [];
  const due = dueWords(vocab), fresh = newWords(vocab, CONFIG.daily_new_words);
  const session = shuffle([...due, ...fresh]);
  if (!session.length) { markTask('vocab'); toast('今天没有待复习的单词，已完成'); return onExit(); }
  const host = el('div');
  panel.replaceChildren(dailyHeader('背单词', onExit),
    el('p', { class: 'sub' }, `${session.length} 个（复习 ${due.length} · 新词 ${fresh.length}）· 1不认识 2模糊 3认识`), host);
  flashcardSession(host, session, () => { markTask('vocab'); toast('背单词完成 ✓'); setTimeout(onExit, 600); });
  panel.tabIndex = 0;
  panel.onkeydown = e => {
    if (e.key === ' ') { e.preventDefault(); host._flip && host._flip(); }
    else if (e.key === '1') host._rate && host._rate(1);
    else if (e.key === '2') host._rate && host._rate(3);
    else if (e.key === '3') host._rate && host._rate(5);
  };
}

function runDailyMCQ(panel, n, onExit, title) {
  const pool = shuffle(Cache.drill_grammar || []).slice(0, n);
  let i = 0, right = 0;
  const head = el('p', { class: 'sub' }), box = el('div');
  panel.replaceChildren(dailyHeader(title, onExit), head, box);
  next();
  function next() {
    if (i >= pool.length) { markTask('grammar'); toast(`语法完成，正确 ${right}/${pool.length}`); return onExit(); }
    head.textContent = `第 ${i + 1} / ${pool.length} 题 · 正确 ${right}`;
    const q = pool[i];
    box.replaceChildren(mcqCard(q, {
      onAnswer: ok => {
        bumpDaily('grammar');
        if (ok) right++; else addWrong({ kind: 'grammar', q });
        box.append(el('div', { class: 'row', style: 'margin-top:12px' },
          el('button', { class: 'btn', onclick: () => { i++; next(); } }, i + 1 >= pool.length ? '完成 ✓' : '下一题 →')));
      }
    }));
  }
}

async function runDailyComp(panel, onExit) {
  const useReading = Math.random() < 0.5;
  const pool = await cached(useReading ? 'drill_reading' : 'drill_cloze', useReading ? '/api/drill/reading' : '/api/drill/cloze');
  if (!pool.length) { markTask('comp'); return onExit(); }
  const item = pool[Math.floor(Math.random() * pool.length)];
  const block = useReading ? readingBlock(item, { instant: true }) : clozeBlock(item, { instant: true });
  panel.replaceChildren(dailyHeader(useReading ? '阅读理解' : '完形填空', onExit), block,
    el('div', { class: 'row', style: 'margin:16px 0' },
      el('button', { class: 'btn', onclick: () => { markTask('comp'); toast('阅读完成 ✓'); onExit(); } }, '完成本篇 ✓')));
}

async function runDailyTrans(panel, n, onExit) {
  const list = await cached('translation', '/api/translation');
  const items = shuffle(list).slice(0, n);
  let i = 0;
  const head = el('p', { class: 'sub' }), box = el('div');
  panel.replaceChildren(dailyHeader('汉译英', onExit), head, box);
  render();
  function render() {
    if (i >= items.length) { markTask('trans'); toast('汉译英完成 ✓'); return onExit(); }
    const q = items[i];
    head.textContent = `第 ${i + 1} / ${items.length} 句 · 考点：${q.point || '综合'}`;
    const ta = el('textarea', { placeholder: '输入你的英文翻译…' });
    const result = el('div');
    const nextBtn = el('button', { class: 'btn subtle', onclick: () => { i++; render(); } }, i + 1 >= items.length ? '完成 ✓' : '下一句 →');
    box.replaceChildren(el('div', { class: 'card' }, el('div', { class: 'stem' }, q.zh), ta,
      el('div', { class: 'row', style: 'margin-top:12px' },
        el('button', { class: 'btn', onclick: grade }, 'AI 批改'),
        el('button', { class: 'btn ghost', onclick: () => result.replaceChildren(el('div', { class: 'explain ok' }, '参考：' + q.ref)) }, '看参考'),
        el('span', { class: 'spacer' }), nextBtn), result));
    async function grade() {
      if (!ta.value.trim()) return toast('先写点东西');
      if (!CONFIG.api_key) { result.replaceChildren(el('div', { class: 'explain ok' }, '未配置 AI，参考：' + q.ref)); return; }
      result.replaceChildren(el('div', { class: 'explain' }, el('span', { class: 'spin' }), ' AI 批改中…'));
      try {
        const r = await postJSON('/api/grade', { type: 'translation', zh: q.zh, ref: q.ref, point: q.point, answer: ta.value });
        result.replaceChildren(gradeView(r, q.ref));
        if (typeof r.score === 'number' && r.score < 3) addWrong({ kind: 'translation', q });
      } catch (e) { result.replaceChildren(el('div', { class: 'explain no' }, '批改失败：' + e.message)); }
    }
  }
}

/* ============ 背单词 ============ */
// 共享单词卡会话：队列式，「不认识」当次稍后重现，按 SM-2 安排下次复习。
// host 上挂 _flip/_rate 供键盘调用。返回结束统计交给 onDone。
function flashcardSession(host, words, onDone) {
  const total = words.length;
  let graduated = 0;
  const queue = words.slice();
  const bar = el('span');
  const stage = el('div', { class: 'card' });
  host.replaceChildren(el('div', { class: 'progressbar' }, bar), stage);
  render();
  function render() {
    if (!queue.length) {
      bar.style.width = '100%';
      stage.replaceChildren(el('div', { class: 'empty' },
        el('div', { style: 'font-size:34px' }, '✅'),
        el('p', {}, `本组 ${total} 个单词已全部记住！`)));
      host._flip = host._rate = null;
      onDone && onDone(total);
      return;
    }
    bar.style.width = (graduated / total * 100) + '%';
    const w = queue[0];
    let flipped = false;
    const spk = el('button', { class: 'speak', title: '朗读', onclick: e => { e.stopPropagation(); speak(w.word); } }, '🔊');
    const face = el('div', { class: 'flash' }, el('div', { class: 'word' }, w.word, spk), el('div', { class: 'pos' }, w.pos));
    stage.replaceChildren(face);
    speak(w.word);
    host._flip = reveal;
    host._rate = null;
    face.onclick = reveal;
    function reveal() {
      if (flipped) return; flipped = true;
      host._rate = rate;
      face.append(el('div', { class: 'mean' }, w.meaning));
      const mk = (label, q, cls) => el('button', { class: 'btn ' + cls, onclick: () => rate(q) },
        label, el('small', { class: 'iv' }, q < 3 ? '稍后重现' : '+' + fmtInterval(srsPeekInterval(w.word, q))));
      stage.append(el('div', { class: 'rate-row' }, mk('不认识', 1, 'subtle'), mk('模糊', 3, 'ghost'), mk('认识', 5, '')));
    }
    function rate(q) {
      srsReview(w.word, q);
      queue.shift();
      if (q < 3) queue.splice(Math.min(queue.length, 5), 0, w); // 当次稍后重现
      else graduated++;
      render();
    }
  }
}

Views.vocab = async () => {
  const root = el('div');
  const vocab = await cached('vocab', '/api/vocab');
  const due = dueWords(vocab);
  const fresh = newWords(vocab, CONFIG.daily_new_words);
  const session = shuffle([...due, ...fresh]);
  root.append(el('h1', {}, '背单词'));
  if (!session.length) {
    root.append(el('div', { class: 'empty' },
      el('div', { style: 'font-size:34px' }, '🎉'),
      el('p', {}, '今天到期的单词都复习完了！'),
      el('p', { class: 'hint' }, `未来 7 天还有 ${dueForecast(vocab, 7)} 个词将到期复习。`)));
    return root;
  }
  const host = el('div');
  root.append(
    el('p', { class: 'sub' }, `本次 ${session.length} 个（复习 ${due.length} · 新词 ${fresh.length}）· 空格翻面 / 1不认识 2模糊 3认识 / P 重读`),
    host);
  flashcardSession(host, session, () => { });
  root.tabIndex = 0;
  root.addEventListener('keydown', e => {
    if (e.key === ' ') { e.preventDefault(); host._flip && host._flip(); }
    else if (e.key === '1') host._rate && host._rate(1);
    else if (e.key === '2') host._rate && host._rate(3);
    else if (e.key === '3') host._rate && host._rate(5);
    else if (e.key === 'p' || e.key === 'P') { const w = session[0]; w && speak(w.word); }
  });
  setTimeout(() => root.focus(), 0);
  return root;
};

/* ============ 分项刷题 ============ */
Views.drill = async () => {
  const root = el('div');
  root.append(el('h1', {}, '分项刷题'), el('p', { class: 'sub' }, '选择题型，即时判分并显示解析'));
  root.append(el('div', { class: 'grid cards' },
    tileFn('🔤', '词汇与语法', '单选题', () => drillGrammar(root)),
    tileFn('🧩', '完形填空', '多选一', () => drillCloze(root)),
    tileFn('📖', '阅读理解', '篇章理解', () => drillReading(root)),
    tileFn('🤖', 'AI 出题', '按考点生成新题（弱项强化）', () => drillGenerate(root)),
  ));
  return root;
};

function mostCommon(arr) {
  const c = {}; let best = arr[0], bn = 0;
  arr.forEach(x => { c[x] = (c[x] || 0) + 1; if (c[x] > bn) { bn = c[x]; best = x; } });
  return best;
}
async function drillGenerate(root) {
  const tags = Progress.data.wrong.filter(w => w.kind === 'grammar' && w.q.tag).map(w => w.q.tag.replace(/^AI生成 · /, ''));
  const suggest = tags.length ? mostCommon(tags) : '虚拟语气';
  const input = el('input', { type: 'text', value: suggest, placeholder: '考点，如 虚拟语气 / 非谓语动词 / 定语从句' });
  const nSel = el('select', {}, ...[5, 8, 10].map(n => el('option', { value: n }, n + ' 题')));
  const box = el('div');
  root.replaceChildren(el('div', { class: 'row' }, el('h1', {}, 'AI 出题'), el('span', { class: 'spacer' }),
    el('button', { class: 'btn subtle', onclick: () => go('drill') }, '返回')),
    el('p', { class: 'sub' }, '根据考点用 DeepSeek 生成考试风格的语法题，做错自动进错题本'),
    el('div', { class: 'card' }, el('label', { class: 'fld' }, '考点'), input,
      el('div', { class: 'row', style: 'margin-top:12px' }, nSel,
        el('button', { class: 'btn', onclick: gen }, '生成练习'))),
    box);
  async function gen() {
    if (!input.value.trim()) return toast('填个考点');
    if (!CONFIG.api_key) return toast('需管理员先在「设置」配置 DeepSeek');
    box.replaceChildren(el('div', { class: 'explain' }, el('span', { class: 'spin' }), ' AI 出题中（约十几秒）…'));
    try {
      const r = await postJSON('/api/generate', { topic: input.value.trim(), n: parseInt(nSel.value) });
      if (!r.questions || !r.questions.length) return box.replaceChildren(el('div', { class: 'explain no' }, '生成失败，换个考点再试'));
      runGenQuiz(box, r.questions);
    } catch (e) { box.replaceChildren(el('div', { class: 'explain no' }, '出题失败：' + e.message)); }
  }
}
function runGenQuiz(box, pool) {
  let i = 0, right = 0;
  const head = el('p', { class: 'sub' }), area = el('div');
  box.replaceChildren(head, area);
  next();
  function next() {
    if (i >= pool.length) { area.replaceChildren(doneCard(right, pool.length, () => { i = 0; right = 0; next(); })); return; }
    head.textContent = `第 ${i + 1} / ${pool.length} 题 · 正确 ${right}`;
    const q = pool[i];
    area.replaceChildren(mcqCard(q, {
      onAnswer: ok => {
        bumpDaily('grammar');
        if (ok) right++; else addWrong({ kind: 'grammar', q });
        area.append(el('div', { class: 'row', style: 'margin-top:12px' },
          el('button', { class: 'btn', onclick: () => { i++; next(); } }, i + 1 >= pool.length ? '完成 ✓' : '下一题 →')));
      }
    }));
  }
}
function tileFn(ico, h, p, fn) {
  return el('div', { class: 'card click tile', onclick: fn },
    el('div', { class: 'tile-ico' }, ico), el('h3', {}, h), el('p', {}, p));
}

async function drillGrammar(root) {
  const pool = shuffle(await cached('drill_grammar', '/api/drill/grammar'));
  let i = 0, right = 0;
  const head = el('p', { class: 'sub' });
  const box = el('div');
  root.replaceChildren(el('div', { class: 'row' }, el('h1', {}, '词汇与语法'),
    el('span', { class: 'spacer' }), el('button', { class: 'btn subtle', onclick: () => go('drill') }, '返回')),
    head, box);
  next();
  function next() {
    if (i >= pool.length) { box.replaceChildren(doneCard(right, pool.length, () => drillGrammar(root))); return; }
    head.textContent = `第 ${i + 1} / ${pool.length} 题 · 正确 ${right}`;
    const q = pool[i];
    box.replaceChildren(mcqCard(q, {
      onAnswer: ok => {
        bumpDaily('grammar');
        if (ok) right++; else addWrong({ kind: 'grammar', q });
        box.append(el('div', { class: 'row', style: 'margin-top:12px' },
          el('button', { class: 'btn', onclick: () => { i++; next(); } }, '下一题 →')));
      }
    }));
  }
}

async function drillCloze(root) {
  const pool = await cached('drill_cloze', '/api/drill/cloze');
  if (!pool.length) { root.replaceChildren(el('div', { class: 'empty' }, '暂无完形填空题')); return; }
  const cz = pool[Math.floor(Math.random() * pool.length)];
  root.replaceChildren(el('div', { class: 'row' }, el('h1', {}, '完形填空'),
    el('span', { class: 'spacer' }), el('button', { class: 'btn subtle', onclick: () => go('drill') }, '返回')),
    clozeBlock(cz, { instant: true }));
}

function clozeBlock(cz, { instant, record }) {
  const wrap = el('div');
  wrap.append(el('div', { class: 'passage', html: clozeHTML(cz.passage) }));
  let right = 0, done = 0;
  const sums = el('div');
  cz.items.forEach(it => {
    const ansIdx = answerIndex(it.answer);
    const line = el('div', { class: 'card', style: 'padding:12px 14px;margin:8px 0' });
    line.append(el('div', { class: 'row', style: 'margin-bottom:6px' }, el('span', { class: 'pill tag' }, '第 ' + it.n + ' 空')));
    const btns = it.options.map((o, i) => el('button', { class: 'opt', style: 'margin:5px 0', onclick: () => pick(i) },
      el('span', { class: 'lab' }, LETTERS[i]), o));
    btns.forEach(b => line.append(b));
    let answered = false;
    function pick(i) {
      if (answered) return; answered = true; done++;
      const ok = i === ansIdx;
      if (instant) { btns.forEach((b, j) => { b.disabled = true; if (j === ansIdx) b.classList.add('correct'); }); if (!ok) btns[i].classList.add('wrong'); }
      else btns.forEach((b, j) => { b.disabled = true; if (j === i) b.classList.add('correct'); });
      if (ok) right++; record && record(it.n, i, ok);
      if (instant) bumpDaily('comp');
      if (instant && done === cz.items.length) sums.replaceChildren(el('div', { class: 'explain ok' }, `完成！正确 ${right} / ${cz.items.length}`));
    }
    wrap.append(line);
  });
  wrap.append(sums);
  wrap._score = () => right;
  return wrap;
}
function clozeHTML(p) {
  return escapeHTML(p).replace(/\{\{(\d+)\}\}/g, (_, n) => `<b style="color:var(--accent)">(${n})__</b>`);
}

async function drillReading(root) {
  const pool = await cached('drill_reading', '/api/drill/reading');
  if (!pool.length) { root.replaceChildren(el('div', { class: 'empty' }, '暂无阅读题')); return; }
  const p = pool[Math.floor(Math.random() * pool.length)];
  root.replaceChildren(el('div', { class: 'row' }, el('h1', {}, '阅读理解'),
    el('span', { class: 'spacer' }), el('button', { class: 'btn subtle', onclick: () => go('drill') }, '返回')),
    readingBlock(p, { instant: true }));
}
function readingBlock(p, { instant, record }) {
  const wrap = el('div');
  wrap.append(el('div', { class: 'passage' }, p.passage));
  let right = 0;
  p.questions.forEach((q, qi) => wrap.append(mcqCard(q, {
    instant, onAnswer: (ok, i) => { if (instant) bumpDaily('comp'); if (ok) right++; else if (instant) addWrong({ kind: 'reading', q }); record && record(qi, i, ok); }
  })));
  wrap._score = () => right;
  return wrap;
}

/* ============ 汉译英 ============ */
Views.translate = async () => {
  const root = el('div');
  const list = await cached('translation', '/api/translation');
  let pool = shuffle(list);
  let i = 0;
  const head = el('p', { class: 'sub' });
  const box = el('div');
  root.append(el('h1', {}, '汉译英'), head, box);
  render();
  function render() {
    const q = pool[i % pool.length];
    head.textContent = `第 ${(i % pool.length) + 1} / ${pool.length} 句 · 考点：${q.point || '综合'}`;
    const ta = el('textarea', { placeholder: '在此输入你的英文翻译…' });
    const result = el('div');
    box.replaceChildren(el('div', { class: 'card' },
      el('div', { class: 'stem' }, q.zh), ta,
      el('div', { class: 'row', style: 'margin-top:12px' },
        el('button', { class: 'btn', onclick: grade }, 'AI 批改'),
        el('button', { class: 'btn ghost', onclick: showRef }, '看参考答案'),
        el('span', { class: 'spacer' }),
        el('button', { class: 'btn subtle', onclick: () => { i++; render(); } }, '下一句 →')),
      result));
    async function grade() {
      if (!ta.value.trim()) return toast('先写点东西再批改');
      if (!CONFIG.api_key) return toast('请先到「设置」填写 DeepSeek API key');
      result.replaceChildren(el('div', { class: 'explain' }, el('span', { class: 'spin' }), ' AI 正在批改…'));
      try {
        const r = await postJSON('/api/grade', { type: 'translation', zh: q.zh, ref: q.ref, point: q.point, answer: ta.value });
        result.replaceChildren(gradeView(r, q.ref));
        bumpDaily('trans');
        if (typeof r.score === 'number' && r.score < 3) addWrong({ kind: 'translation', q });
      } catch (e) { result.replaceChildren(el('div', { class: 'explain no' }, '批改失败：' + e.message)); }
    }
    function showRef() { bumpDaily('trans'); result.replaceChildren(el('div', { class: 'explain ok' }, el('b', {}, '参考译文：'), ' ' + q.ref)); }
  }
  return root;
};
function gradeView(r, ref) {
  if (r.raw) return el('div', { class: 'explain', html: escapeHTML(r.raw).replace(/\n/g, '<br>') });
  const box = el('div', { class: 'card', style: 'margin-top:12px' });
  if (typeof r.score === 'number') box.append(el('div', { class: 'row' },
    el('span', { class: 'score-big ' + (r.score >= 3 ? 'pass' : 'fail') }, r.score), el('span', { class: 'k' }, ' / 4 分')));
  if (r.comment) box.append(el('div', { class: 'explain' }, r.comment));
  if (r.correction) box.append(el('div', { class: 'explain ok' }, el('b', {}, '更地道：'), ' ' + r.correction));
  else if (ref) box.append(el('div', { class: 'explain ok' }, el('b', {}, '参考：'), ' ' + ref));
  return box;
}

/* ============ 短文写作 ============ */
const WRITING_TOPICS = [
  { title: 'On Internet', outline: ['因特网的重要性；', '使用因特网出现的问题；', '结论。'], min_words: 120 },
  { title: 'The Importance of Learning English', outline: ['学习英语为什么重要；', '如何学好英语；', '你的看法。'], min_words: 120 },
  { title: 'My View on Online Shopping', outline: ['网购的优点；', '网购存在的问题；', '结论。'], min_words: 120 },
  { title: 'How to Keep Healthy', outline: ['健康的重要性；', '保持健康的方法；', '结论。'], min_words: 120 },
];
Views.writing = async () => {
  const root = el('div');
  let topic = WRITING_TOPICS[0];
  const sel = el('select', { onchange: e => { topic = WRITING_TOPICS[e.target.value]; renderTopic(); } },
    ...WRITING_TOPICS.map((t, i) => el('option', { value: i }, t.title)));
  const card = el('div', { class: 'card' });
  root.append(el('h1', {}, '短文写作'),
    el('p', { class: 'sub' }, '满分 20 分 · 不少于 120 词 · AI 打分并给出范文'),
    el('label', { class: 'fld' }, '选择题目'), sel, el('div', { style: 'height:14px' }), card);
  renderTopic();
  function renderTopic() {
    const ta = el('textarea', { placeholder: '在此用英文写作（建议 120 词以上）…', oninput: () => count.textContent = wordCount(ta.value) + ' 词' });
    const count = el('span', { class: 'hint' }, '0 词');
    const result = el('div');
    card.replaceChildren(
      el('div', { class: 'stem' }, topic.title),
      el('div', { class: 'explain' }, '提纲：' + topic.outline.join(' ')),
      ta, el('div', { class: 'row', style: 'margin-top:6px' }, count),
      el('div', { class: 'row', style: 'margin-top:10px' },
        el('button', { class: 'btn', onclick: grade }, 'AI 批改打分')),
      result);
    async function grade() {
      if (wordCount(ta.value) < 30) return toast('内容太短了');
      if (!CONFIG.api_key) return toast('请先到「设置」填写 DeepSeek API key');
      result.replaceChildren(el('div', { class: 'explain' }, el('span', { class: 'spin' }), ' AI 正在批改…'));
      try {
        const r = await postJSON('/api/grade', { type: 'writing', title: topic.title, outline: topic.outline, min_words: topic.min_words, essay: ta.value });
        result.replaceChildren(writingResult(r));
        Progress.data.history.push({ type: 'writing', ts: Date.now(), title: topic.title, score: r.score });
        Progress.save();
      } catch (e) { result.replaceChildren(el('div', { class: 'explain no' }, '批改失败：' + e.message)); }
    }
  }
  return root;
};
function wordCount(s) { return (s.trim().match(/[A-Za-z'-]+/g) || []).length; }
function writingResult(r) {
  if (r.raw) return el('div', { class: 'explain', html: escapeHTML(r.raw).replace(/\n/g, '<br>') });
  const box = el('div', { class: 'card', style: 'margin-top:12px' });
  if (typeof r.score === 'number') box.append(el('div', { class: 'row' },
    el('span', { class: 'score-big ' + (r.score >= 12 ? 'pass' : 'fail') }, r.score), el('span', { class: 'k' }, ' / 20 分')));
  if (r.comment) box.append(el('div', { class: 'explain' }, r.comment));
  if (Array.isArray(r.problems) && r.problems.length) {
    box.append(el('h2', {}, '主要问题'));
    r.problems.forEach(p => box.append(el('div', { class: 'explain no' }, typeof p === 'string' ? p : `${p.error || ''} → ${p.fix || p.correction || ''}`)));
  }
  if (r.improved) { box.append(el('h2', {}, '提升版范文')); box.append(el('div', { class: 'passage' }, r.improved)); }
  return box;
}

/* ============ 错题本 ============ */
Views.review = async () => {
  const root = el('div');
  const w = Progress.data.wrong;
  root.append(el('h1', {}, '错题本'), el('p', { class: 'sub' }, `共 ${w.length} 题 · 做对后自动移除`));
  if (!w.length) { root.append(el('div', { class: 'empty' }, '还没有错题，继续加油！')); return root; }
  const list = el('div');
  root.append(list);
  render();
  function render() {
    list.replaceChildren();
    Progress.data.wrong.forEach((item, idx) => {
      if (item.kind === 'translation') {
        list.append(el('div', { class: 'card', style: 'margin:10px 0' },
          el('div', { class: 'row' }, el('span', { class: 'pill tag' }, '汉译英'), el('span', { class: 'spacer' }),
            el('button', { class: 'btn subtle', onclick: () => { removeWrong(idx); render(); } }, '移除')),
          el('div', { class: 'stem', style: 'margin-top:8px' }, item.q.zh),
          el('div', { class: 'explain ok' }, '参考：' + item.q.ref)));
      } else {
        const card = mcqCard(item.q, { onAnswer: ok => { if (ok) { toast('答对，已移除'); removeWrong(idx); render(); } } });
        card.style.margin = '10px 0';
        card.insertBefore(el('div', { class: 'row' }, el('span', { class: 'pill tag' }, kindLabel(item.kind)), el('span', { class: 'spacer' }),
          el('button', { class: 'btn subtle', onclick: () => { removeWrong(idx); render(); } }, '移除')), card.firstChild);
        list.append(card);
      }
    });
  }
  return root;
};
function kindLabel(k) { return { grammar: '语法', reading: '阅读', cloze: '完形' }[k] || k; }

/* ============ 登录 / 注册 ============ */
Views.login = async () => {
  const root = el('div', { class: 'auth-wrap' });
  let mode = 'login';
  const card = el('div', { class: 'card auth-card' });
  root.append(el('div', { class: 'auth-logo' }, '深大学位英语 · 备考'), card);
  render();
  function render() {
    const uname = el('input', { type: 'text', placeholder: '用户名（字母/数字/下划线）', autofocus: 'true' });
    const name = el('input', { type: 'text', placeholder: '你的姓名' });
    const pw = el('input', { type: 'password', placeholder: '密码（至少 4 位）' });
    const msg = el('div', { class: 'hint', style: 'color:var(--bad);min-height:18px' });
    const submit = async () => {
      try {
        if (mode === 'login') await authLogin(uname.value.trim(), pw.value);
        else await authRegister(uname.value.trim(), name.value.trim(), pw.value);
        enterApp();
      } catch (e) { msg.textContent = e.message; }
    };
    const onEnter = e => { if (e.key === 'Enter') submit(); };
    [uname, name, pw].forEach(i => i.addEventListener('keydown', onEnter));
    card.replaceChildren(
      el('h2', { style: 'margin:2px 0 16px' }, mode === 'login' ? '登录' : '注册新账号'),
      el('label', { class: 'fld' }, '用户名'), uname,
      ...(mode === 'register' ? [el('label', { class: 'fld' }, '姓名'), name] : []),
      el('label', { class: 'fld' }, '密码'), pw, msg,
      el('button', { class: 'btn', style: 'width:100%;margin-top:8px', onclick: submit }, mode === 'login' ? '登录' : '注册并进入'),
      el('div', { class: 'auth-switch' },
        mode === 'login' ? '还没有账号？' : '已有账号？',
        el('a', { onclick: () => { mode = mode === 'login' ? 'register' : 'login'; render(); } },
          mode === 'login' ? '去注册' : '去登录')));
    setTimeout(() => uname.focus(), 0);
  }
  return root;
};

/* ============ 用户管理（admin） ============ */
Views.admin = async () => {
  const root = el('div');
  root.append(el('h1', {}, '用户管理'), el('p', { class: 'sub' }, '创建/重置/删除账号 · 仅管理员可见'));
  const listBox = el('div');
  // 新建用户
  const nu = el('input', { type: 'text', placeholder: '用户名' });
  const nn = el('input', { type: 'text', placeholder: '姓名' });
  const np = el('input', { type: 'password', placeholder: '初始密码' });
  root.append(el('div', { class: 'card' }, el('h2', { style: 'margin-top:0' }, '新建账号'),
    el('div', { class: 'row' }, nu, nn, np,
      el('button', {
        class: 'btn', onclick: async () => {
          try { await postJSON('/api/admin/create', { username: nu.value.trim(), name: nn.value.trim(), password: np.value }); toast('已创建'); nu.value = nn.value = np.value = ''; load(); }
          catch (e) { toast(e.message); }
        }
      }, '创建'))),
    el('h2', {}, '全部账号'), listBox);
  await load();
  async function load() {
    const users = await getJSON('/api/admin/users');
    listBox.replaceChildren(...users.map(u => el('div', { class: 'card', style: 'margin:8px 0;padding:13px 16px' },
      el('div', { class: 'row' },
        el('b', {}, u.name), el('span', { class: 'pill' + (u.role === 'admin' ? ' tag' : '') }, u.role === 'admin' ? '管理员' : '学员'),
        el('span', { class: 'hint' }, '@' + u.username), el('span', { class: 'spacer' }),
        el('button', {
          class: 'btn subtle', onclick: async () => {
            const np = prompt('设置「' + u.name + '」的新密码（至少4位）'); if (!np) return;
            try { await postJSON('/api/admin/reset', { username: u.username, password: np }); toast('密码已重置'); } catch (e) { toast(e.message); }
          }
        }, '重置密码'),
        u.username === 'admin' ? null : el('button', {
          class: 'btn subtle', onclick: async () => {
            if (!confirm('删除账号 ' + u.name + '？其学习进度也会删除')) return;
            try { await postJSON('/api/admin/delete', { username: u.username }); toast('已删除'); load(); } catch (e) { toast(e.message); }
          }
        }, '删除')))));
  }
  return root;
};

/* ============ 全真模拟考 ============ */
function examMCQ(q, onPick) {
  const wrap = el('div', { class: 'card', style: 'margin:10px 0' });
  wrap.append(el('div', { class: 'stem', html: formatStem(q.stem) }));
  const btns = q.options.map((o, i) => el('button', { class: 'opt', onclick: () => sel(i) },
    el('span', { class: 'lab' }, LETTERS[i]), o));
  btns.forEach(b => wrap.append(b));
  function sel(i) { btns.forEach((b, j) => b.classList.toggle('correct', i === j)); onPick(i); }
  return wrap;
}
Views.exam = async () => {
  const root = el('div');
  const exams = await cached('exams', '/api/exams');
  root.append(el('h1', {}, '全真模拟考'),
    el('p', { class: 'sub' }, '题型与配分：词汇语法 20 + 完形 20 + 阅读 20 + 汉译英 20 + 写作 20 · 限时 100 分钟'),
    el('div', { class: 'grid cards' },
      ...exams.map((ex, i) => el('div', { class: 'card click tile', onclick: () => start(root, ex) },
        el('div', { class: 'tile-ico' }, i === 0 ? '⭐' : '📄'),
        el('h3', {}, ex.name), el('p', {}, i === 0 ? '官方样卷（标准）' : '题库随机组卷'),
        el('div', { class: 'row', style: 'margin-top:10px' }, el('span', { class: 'pill tag' }, '开始考试 ▶'))))));
  return root;
};
function start(root, ex) {
  const ans = { grammar: Array(ex.grammar.length).fill(-1), cloze: {}, reading: [], translation: Array(ex.translation.length).fill(''), writing: '' };
  let remain = ex.duration_min * 60;
  const timer = el('span', { class: 'timer' });
  const bar = el('div', { class: 'topbar', style: 'top:52px;justify-content:space-between' },
    el('b', {}, ex.name), el('span', {}, '剩余 ', timer),
    el('button', { class: 'btn', onclick: submit }, '交卷'));
  const body = el('div');
  root.replaceChildren(bar, body);
  const tick = setInterval(() => {
    remain--; timer.textContent = fmtTime(remain); timer.classList.toggle('low', remain < 300);
    if (remain <= 0) { clearInterval(tick); submit(); }
  }, 1000);
  timer.textContent = fmtTime(remain);

  // I 词汇语法
  body.append(el('h2', {}, 'I. 词汇与语法'));
  ex.grammar.forEach((q, i) => body.append(examMCQ(q, idx => ans.grammar[i] = idx)));
  // II 完形
  body.append(el('h2', {}, 'II. 完形填空'));
  body.append(clozeBlock(ex.cloze, { instant: false, record: (n, i) => ans.cloze[n] = i }));
  // III 阅读
  body.append(el('h2', {}, 'III. 阅读理解'));
  ex.reading.forEach((p, pi) => {
    ans.reading[pi] = Array(p.questions.length).fill(-1);
    body.append(el('div', { class: 'passage' }, p.passage));
    p.questions.forEach((q, qi) => body.append(examMCQ(q, idx => ans.reading[pi][qi] = idx)));
  });
  // IV 汉译英
  body.append(el('h2', {}, 'IV. 句子汉译英'));
  ex.translation.forEach((t, i) => {
    const ta = el('textarea', { oninput: e => ans.translation[i] = e.target.value, placeholder: '英文翻译…' });
    body.append(el('div', { class: 'card', style: 'margin:10px 0' }, el('div', { class: 'stem' }, (i + 1) + '. ' + t.zh), ta));
  });
  // V 写作
  body.append(el('h2', {}, 'V. 短文写作'));
  const wta = el('textarea', { oninput: e => ans.writing = e.target.value, placeholder: '英文作文（≥120 词）…', style: 'min-height:220px' });
  body.append(el('div', { class: 'card' }, el('div', { class: 'stem' }, ex.writing.title),
    el('div', { class: 'explain' }, '提纲：' + ex.writing.outline.join(' ')), wta));
  body.append(el('div', { class: 'row', style: 'margin:18px 0' }, el('button', { class: 'btn', onclick: submit }, '交卷并评分')));

  let submitted = false;
  async function submit() {
    if (submitted) return; submitted = true; clearInterval(tick);
    // 客观题判分
    let gN = 0; ex.grammar.forEach((q, i) => { if (ans.grammar[i] === answerIndex(q.answer)) gN++; });
    let cN = 0; ex.cloze.items.forEach(it => { if (ans.cloze[it.n] === answerIndex(it.answer)) cN++; });
    let rN = 0, rTotal = 0; ex.reading.forEach((p, pi) => p.questions.forEach((q, qi) => { rTotal++; if (ans.reading[pi][qi] === answerIndex(q.answer)) rN++; }));
    const gradeBox = el('div', { class: 'explain' }, el('span', { class: 'spin' }), ' AI 正在批改主观题…');
    root.replaceChildren(el('h1', {}, '成绩单'), gradeBox);
    // 主观题 AI 评分（并行）
    let tScore = 0, wScore = 0, detail = [];
    if (CONFIG.api_key) {
      try {
        const tr = await Promise.all(ex.translation.map((t, i) =>
          ans.translation[i].trim() ? postJSON('/api/grade', { type: 'translation', zh: t.zh, ref: t.ref, point: t.point, answer: ans.translation[i] }) : { score: 0 }));
        tr.forEach(r => { tScore += (typeof r.score === 'number' ? r.score : 0); });
        const wr = ans.writing.trim() ? await postJSON('/api/grade', { type: 'writing', title: ex.writing.title, outline: ex.writing.outline, min_words: ex.writing.min_words, essay: ans.writing }) : { score: 0 };
        wScore = typeof wr.score === 'number' ? wr.score : 0;
        detail = { tr, wr };
      } catch (e) { toast('主观题批改失败：' + e.message); }
    } else { toast('未配置 DeepSeek，主观题按 0 分计'); }
    // 各部分按满分 20 归一化，兼容随机组卷的不同题量
    const gScore = ex.grammar.length ? gN / ex.grammar.length * 20 : 0;
    const czScore = ex.cloze.items.length ? cN / ex.cloze.items.length * 20 : 0;
    const rScore = rTotal ? rN / rTotal * 20 : 0;
    const total = gScore + czScore + rScore + tScore + wScore;
    Progress.data.history.push({ type: 'mock', ts: Date.now(), score: Math.round(total), exam: ex.name });
    Progress.save();
    root.replaceChildren(el('h1', {}, '成绩单'),
      el('div', { class: 'card' },
        el('div', { class: 'row' }, el('span', { class: 'score-big ' + (total >= 60 ? 'pass' : 'fail') }, Math.round(total)), el('span', { class: 'k' }, ' / 100')),
        brkTable([['词汇与语法', `${gScore.toFixed(1)} / 20`], ['完形填空', `${czScore.toFixed(1)} / 20`], ['阅读理解', `${rScore.toFixed(1)} / 20`],
        ['句子汉译英', `${tScore.toFixed(1)} / 20`], ['短文写作', `${wScore} / 20`]]),
        el('div', { class: 'row', style: 'margin-top:12px' },
          el('button', { class: 'btn', onclick: () => go('exam') }, '再考一次'),
          el('button', { class: 'btn ghost', onclick: () => go('overview') }, '返回总览'))),
      subjectiveReview(ex, ans, detail));
  }
}
function brkTable(rows) {
  const t = el('table', { class: 'brk' });
  rows.forEach(([k, v]) => t.append(el('tr', {}, el('td', {}, k), el('td', {}, v))));
  return t;
}
function subjectiveReview(ex, ans, detail) {
  const box = el('div');
  if (!detail || !detail.tr) return box;
  box.append(el('h2', {}, '汉译英点评'));
  ex.translation.forEach((t, i) => {
    const r = detail.tr[i] || {};
    box.append(el('div', { class: 'card', style: 'margin:8px 0' },
      el('div', { class: 'stem' }, t.zh),
      el('div', { class: 'hint' }, '你的：' + (ans.translation[i] || '（未作答）')),
      typeof r.score === 'number' ? el('div', { class: 'explain' }, `${r.score}/4 · ${r.comment || ''}`) : null,
      el('div', { class: 'explain ok' }, '参考：' + t.ref)));
  });
  if (detail.wr) { box.append(el('h2', {}, '作文点评')); box.append(writingResult(detail.wr)); }
  return box;
}

/* ============ 设置 ============ */
Views.settings = async () => {
  const root = el('div');
  const cfg = await getJSON('/api/config');
  const key = el('input', { type: 'password', placeholder: cfg.api_key ? '已设置（留空则不修改）' : 'sk-…' });
  const base = el('input', { type: 'text', value: cfg.base_url || 'https://api.deepseek.com' });
  const model = el('input', { type: 'text', value: cfg.model || 'deepseek-chat' });
  const daily = el('input', { type: 'text', value: cfg.daily_new_words || 20 });
  const exam = el('input', { type: 'text', value: Progress.data.examDate || EXAM_DATE });
  root.append(el('h1', {}, '设置'),
    el('p', { class: 'sub' }, 'DeepSeek 密钥仅保存在本机 data/config.json，由本地后端代理调用，不会上传别处。'),
    el('div', { class: 'card' },
      el('label', { class: 'fld' }, 'DeepSeek API Key'), key,
      el('label', { class: 'fld' }, '接口地址 base_url'), base,
      el('label', { class: 'fld' }, '模型名'), model,
      el('div', { class: 'hint', style: 'margin-top:4px' }, '你的账号可用：deepseek-v4-pro（更强，批改用）/ deepseek-v4-flash（更快更省）。'),
      el('label', { class: 'fld' }, '每日新词量'), daily,
      el('label', { class: 'fld' }, '考试日期 (YYYY-MM-DD)'), exam,
      el('div', { class: 'row', style: 'margin-top:16px' }, el('button', { class: 'btn', onclick: save }, '保存'))));
  async function save() {
    const body = { base_url: base.value.trim(), model: model.value.trim(), daily_new_words: parseInt(daily.value) || 20 };
    if (key.value.trim()) body.api_key = key.value.trim();
    await postJSON('/api/config', body);
    Progress.data.examDate = exam.value.trim() || EXAM_DATE; Progress.save();
    await loadConfig();
    toast('已保存');
    renderNav();
  }
  return root;
};
