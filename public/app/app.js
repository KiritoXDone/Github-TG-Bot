import { button, element as el } from './dom.js';
import { manageTarget, subscriptionForm, targetForm } from './forms.js';
import { heading, showPolicy, showSubscriptions, showTargets } from './views.js';

const app = window.Telegram?.WebApp;
const nav = document.querySelector('.tabs');
const content = document.querySelector('#content');
const feedback = document.querySelector('.feedback');
let snapshot;
let view = 'targets';
let selected = '';
let busy = false;

function syncTheme() {
  document.documentElement.dataset.theme = app?.colorScheme ?? 'light';
}

function notify(message = '', failure = false) {
  feedback.hidden = !message;
  feedback.textContent = message;
  feedback.classList.toggle('error', failure);
}
function reportError(error) {
  notify(error.message, true);
  if (error.status === 409) feedback.append(button('刷新', load, 'button quiet'));
}

async function request(body) {
  const headers = new Headers({ 'X-Telegram-Init-Data': app.initData });
  if (body) headers.set('Content-Type', 'application/json');
  let response;
  try {
    response = await fetch('/api/settings', {
      method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(22000), credentials: 'omit', cache: 'no-store',
    });
  } catch {
    throw new Error('连接失败，请重试。');
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || '设置暂时不可用，请重试。'), { status: response.status });
  return result;
}

function openSubscriptions(targetId) {
  selected = targetId;
  if (view !== 'subscriptions') window.scrollTo(0, 0);
  view = 'subscriptions';
  render();
}

const actions = {
  addTarget: () => targetForm(save),
  editTarget: target => manageTarget(target, save, openSubscriptions),
  togglePre: async (target, receive) => {
    try {
      await save({ action: 'prereleases', target: target.chat_id, receive });
      const controls = [...content.querySelectorAll('[role="switch"]')];
      controls.find(control => control.getAttribute('aria-label') === `${target.title} 接收预发布`)?.focus();
    } catch (error) { reportError(error); }
  },
  addSubscription: targetId => subscriptionForm(snapshot, save, { targetId }),
  editSubscription: existing => subscriptionForm(snapshot, save, { existing }),
  filterBy: openSubscriptions,
  savePolicy: async (revision, chatIds, userIds) => {
    try { await save({ action: 'reply-policy', revision, chatIds, userIds }); }
    catch (error) { reportError(error); }
  },
};

function render() {
  nav.hidden = !snapshot;
  for (const tab of nav.querySelectorAll('[data-view]')) tab.setAttribute('aria-pressed', String(tab.dataset.view === view));
  if (!snapshot) return;
  const children = {
    targets: () => showTargets(snapshot, actions),
    subscriptions: () => showSubscriptions(snapshot, actions, selected),
    policy: () => showPolicy(snapshot, actions),
  }[view]();
  content.replaceChildren(...children);
}

function loading(value) {
  nav.inert = value;
  content.inert = value;
  content.setAttribute('aria-busy', String(value));
  busy = value;
}
function showFailure(message, retry) {
  nav.hidden = true;
  const action = retry ? button('重新加载', load, 'button tonal') : null;
  content.replaceChildren(heading('Bot 设置'), el('div', { class: 'empty' }, el('p', null, message), action));
}

async function load() {
  if (busy) return;
  notify();
  loading(true);
  content.replaceChildren(heading('Bot 设置'), el('p', { class: 'empty', role: 'status' }, '正在读取设置…'));
  try {
    snapshot = await request();
    render();
  } catch (error) {
    showFailure(error.message, error.status !== 401 && error.status !== 403);
  } finally {
    loading(false);
  }
}
async function save(action) {
  if (busy) return;
  loading(true);
  notify('正在保存…');
  try {
    await request(action);
    notify('已保存');
    try {
      snapshot = await request();
      render();
    } catch {
      snapshot = undefined;
      showFailure('已保存。请重新加载以查看最新设置。', true);
    }
  } catch (error) {
    notify();
    throw error;
  } finally {
    loading(false);
  }
}

nav.addEventListener('click', event => {
  const tab = event.target.closest('button[data-view]');
  if (!tab || busy || tab.dataset.view === view) return;
  view = tab.dataset.view;
  notify();
  render();
  window.scrollTo(0, 0);
});
syncTheme();
app?.onEvent('themeChanged', syncTheme);
app?.ready();
app?.expand();
if (app?.initData) load();
else {
  content.setAttribute('aria-busy', 'false');
  showFailure('请在 Telegram 的 Bot 私聊中发送 /settings，然后点「打开 Bot 设置」。', false);
}
