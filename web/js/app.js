/* 路由与初始化 */
const ROUTES = [
  ['overview', '总览'], ['daily', '打卡'], ['vocab', '单词'], ['drill', '刷题'],
  ['translate', '汉译英'], ['writing', '写作'], ['exam', '模拟考'],
  ['review', '错题本'], ['settings', '设置'],
];
let current = 'overview';

function renderNav() {
  const nav = $('#nav');
  if (!ME) { nav.replaceChildren(); $('#countdown').textContent = ''; return; }
  const routes = ME.role === 'admin' ? [...ROUTES, ['admin', '管理']] : ROUTES;
  nav.replaceChildren(...routes.map(([id, label]) =>
    el('button', { class: id === current ? 'active' : '', onclick: () => go(id) },
      label + (id === 'review' && Progress.data.wrong.length ? ` (${Progress.data.wrong.length})` : ''))));
  $('#countdown').replaceChildren(
    el('span', {}, '距考试 '), el('b', {}, String(daysLeft())), el('span', {}, ' 天'),
    el('span', { class: 'user-chip' }, ME.name,
      el('button', { class: 'logout', title: '退出', onclick: doLogout }, '退出')));
}

async function go(route) {
  stopDailyTimer();
  current = route;
  renderNav();
  const view = $('#view');
  view.replaceChildren(el('div', { class: 'empty' }, el('span', { class: 'spin' }), ' 加载中…'));
  try {
    const node = await (Views[route] || Views.overview)();
    view.replaceChildren(node);
    window.scrollTo(0, 0);
  } catch (e) {
    view.replaceChildren(el('div', { class: 'empty' }, '出错了：' + e.message));
  }
}

async function loadConfig() { try { CONFIG = await getJSON('/api/config'); } catch { } }

async function doLogout() { await authLogout(); location.reload(); }

async function enterApp() {
  await Promise.all([Progress.load(), loadConfig()]);
  renderNav();
  go('overview');
}

async function showLogin() {
  $('#nav').replaceChildren(); $('#countdown').textContent = '';
  $('#view').replaceChildren(await Views.login());
}

async function init() {
  await authMe();
  if (ME) enterApp(); else showLogin();
}
init();
