import { button, element as el, eventLabels, targetTypes } from './dom.js';

const dialog = document.querySelector('dialog');
const content = document.querySelector('#dialog-content');

function open(title, fields, submit, { label = '保存', danger = false, extra } = {}) {
  const submitButton = el('button', { type: 'submit', class: `button ${danger ? 'danger' : 'primary'}` }, label);
  const cancel = button('取消', () => dialog.close(), 'button quiet');
  const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const form = el('form', { class: 'stack' },
    el('h2', { id: 'dialog-title' }, title), ...fields, error,
    el('div', { class: 'dialog-actions' }, extra, cancel, submitButton));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const data = new FormData(form);
    error.hidden = true;
    form.inert = true;
    form.setAttribute('aria-busy', 'true');
    try {
      await submit(data);
      dialog.close();
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally {
      form.inert = false;
      form.removeAttribute('aria-busy');
      if (!error.hidden) {
        submitButton.focus();
        error.scrollIntoView({ block: 'nearest' });
      }
    }
  });
  content.replaceChildren(form);
  if (!dialog.open) dialog.showModal();
  form.querySelector('[autofocus]')?.focus();
}
dialog.addEventListener('cancel', event => {
  if (content.querySelector('form')?.inert) event.preventDefault();
});

export function targetForm(save) {
  const input = el('input', { autofocus: true, required: true, name: 'target', maxlength: 40,
    placeholder: '@频道名、群/频道 ID 或 me', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  open('添加推送目标', [
    el('label', { class: 'field' }, '聊天 ID 或频道用户名', input),
    el('p', { class: 'muted' }, '连接群组或频道前，你和 Bot 都需要是管理员。频道还需要开启 Bot 的发布权限。'),
  ], data => save({ action: 'add-target', target: data.get('target').trim() }), { label: '连接' });
}

export function manageTarget(target, save, viewSubscriptions) {
  if (!target.enabled) {
    open('重新连接目标', [el('p', { class: 'muted' }, target.title)],
      () => save({ action: 'add-target', target: target.chat_id }), { label: '连接' });
    return;
  }
  const subscriptions = button('查看订阅', () => {
    dialog.close();
    viewSubscriptions(target.chat_id);
  }, 'button outline start');
  open('管理推送目标', [
    el('p', { class: 'target-name' }, target.title),
    el('p', { class: 'muted' }, `${targetTypes[target.type]} · ${target.chat_id}`),
    el('p', { class: 'notice' }, '停用后会删除这个目标的所有订阅，并取消待发通知。'),
  ], () => save({ action: 'remove-target', target: target.chat_id }), { label: '停用目标', danger: true, extra: subscriptions });
}

export function subscriptionForm(data, save, { existing, targetId } = {}) {
  const targets = data.targets.filter(target => target.enabled);
  const targetSelect = el('select', { name: 'target', required: true, disabled: Boolean(existing) },
    ...targets.map(target => el('option', { value: target.chat_id }, target.title)));
  if (existing || targetId) targetSelect.value = existing?.chat_id ?? targetId;
  const repo = el('input', { name: 'repo', required: true, autofocus: true, maxlength: 140, readonly: Boolean(existing),
    placeholder: 'owner/repo', value: existing?.repo, autocapitalize: 'off', spellcheck: 'false' });
  const thread = el('input', { name: 'thread', inputmode: 'numeric', pattern: '[0-9]+', maxlength: 16, placeholder: '留空表示默认话题',
    value: existing?.thread_id || '', readonly: Boolean(existing) });
  const topic = el('label', { class: 'field' }, '话题 ID', thread);
  function syncTopic() {
    const target = targets.find(item => item.chat_id === targetSelect.value);
    topic.hidden = !target?.is_forum;
    thread.disabled = topic.hidden;
    if (topic.hidden && !existing) thread.value = '';
  }
  syncTopic();
  targetSelect.addEventListener('change', syncTopic);
  const selected = new Set(existing?.events ?? data.defaults);
  const eventOptions = data.events.map(event => el('label', { class: 'choice compact' },
    el('input', { type: 'checkbox', name: 'event', value: event, checked: selected.has(event) }), eventLabels[event] ?? event));
  const choices = el('fieldset', { class: 'plain' }, el('legend', null, '通知事件'), el('div', { class: 'event-grid' }, ...eventOptions));
  const remove = existing ? button('取消订阅', () => {
    open('取消仓库订阅', [el('p', { class: 'muted' }, `取消 ${existing.repo} 在这个目标或话题的订阅，并取消待发通知。`)],
      () => save({ action: 'remove-subscription', target: existing.chat_id, repo: existing.repo, threadId: existing.thread_id }),
      { label: '取消订阅', danger: true, extra: button('返回', () => subscriptionForm(data, save, { existing }), 'button quiet start') });
  }, 'button quiet destructive start') : null;
  open(existing ? '编辑仓库订阅' : '添加仓库订阅', [
    el('label', { class: 'field' }, '仓库', repo),
    el('label', { class: 'field' }, '推送目标', targetSelect),
    topic, choices,
    existing ? null : el('p', { class: 'muted' }, '仓库需要配置指向这个 Bot 的 GitHub Webhook。'),
  ], fields => save({ action: 'save-subscription', target: existing?.chat_id ?? fields.get('target'),
    repo: fields.get('repo').trim(), threadId: Number(fields.get('thread') || existing?.thread_id || 0),
    events: fields.getAll('event') }), { extra: remove });
}
