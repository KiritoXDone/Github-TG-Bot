import { button, element as el, eventLabels, targetTypes } from './dom.js';

function heading(title, action) {
  return el('div', { class: 'section-heading' }, el('h2', null, title), action);
}

function list(items, fallback) {
  return items.length ? el('div', { class: 'stack' }, ...items) : el('p', { class: 'empty' }, fallback);
}

function targetCard(target, count, actions) {
  const icon = el('span', { class: `icon icon--${targetTypes[target.type] === '群组' ? 'group' : target.type}`, 'aria-hidden': 'true' }, el('i'));
  const summary = el('button', { type: 'button', class: 'card-summary', 'aria-label': `管理 ${target.title}` },
    icon, el('span', { class: 'summary-text' }, el('strong', null, target.title),
      el('small', null, `${targetTypes[target.type]} · ${target.enabled ? `${count} 个订阅` : '已停用'}`)),
    el('span', { class: 'chevron', 'aria-hidden': 'true' }));
  summary.addEventListener('click', () => actions.editTarget(target));
  const receive = Boolean(target.receive_prereleases);
  const toggle = el('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(receive),
    'aria-label': `${target.title} 接收预发布` }, el('span', { 'aria-hidden': 'true' }));
  toggle.addEventListener('click', () => actions.togglePre(target, !receive));
  return el('article', { class: 'card target-card' }, summary,
    target.enabled ? el('div', { class: 'release-row' }, el('div', null, el('strong', null, '接收预发布'),
      el('small', null, receive ? '正式版与预发布' : '仅推送正式版本')), toggle) : null);
}

export function showTargets(data, actions) {
  const counts = new Map();
  for (const item of data.subscriptions) counts.set(item.chat_id, (counts.get(item.chat_id) ?? 0) + 1);
  const cards = data.targets.map(target => targetCard(target, counts.get(target.chat_id) ?? 0, actions));
  return [
    heading('推送目标', button('＋ 添加', actions.addTarget, 'button outline')),
    list(cards, '还没有推送目标。'),
  ];
}

export function showSubscriptions(data, actions, selected) {
  const active = data.targets.filter(target => target.enabled);
  const names = new Map(active.map(target => [target.chat_id, target.title]));
  const filter = el('select', { 'aria-label': '按推送目标筛选' }, el('option', { value: '' }, '全部目标'),
    ...active.map(target => el('option', { value: target.chat_id }, target.title)));
  filter.value = names.has(selected) ? selected : '';
  filter.addEventListener('change', () => actions.filterBy(filter.value));
  const cards = data.subscriptions.filter(row => !filter.value || row.chat_id === filter.value).map(row => {
    const subtitle = row.thread_id ? `${names.get(row.chat_id)} · 话题 ${row.thread_id}` : names.get(row.chat_id);
    const summary = el('div', { class: 'summary-text' }, el('strong', null, row.repo), el('small', null, subtitle));
    return el('article', { class: 'card repo-card' },
      el('div', { class: 'repo-summary' }, summary, button('编辑', () => actions.editSubscription(row), 'button quiet')),
      el('div', { class: 'tags' }, ...row.events.map(event => el('span', { class: 'tag' }, eventLabels[event] ?? event))));
  });
  const add = button('＋ 添加', () => actions.addSubscription(filter.value), 'button outline');
  add.disabled = !active.length;
  return [heading('仓库订阅', add), filter, list(cards, '这个范围内还没有仓库订阅。')];
}

export function showPolicy(data, actions) {
  const { policy } = data;
  const allowed = new Set(policy.chatIds);
  const groups = data.targets.filter(target =>
    (target.type === 'group' || target.type === 'supergroup') && (target.enabled || allowed.has(target.chat_id)));
  const known = new Set(groups.map(group => group.chat_id));
  const missing = policy.chatIds.filter(id => !known.has(id)).map(id => ({ chat_id: id, title: id, enabled: false }));
  const groupRows = [...groups, ...missing].map(group => el('label', { class: 'choice' },
    el('input', { type: 'checkbox', name: 'group', value: group.chat_id, checked: allowed.has(group.chat_id) }),
    el('span', null, group.title, group.enabled ? null : el('small', null, '当前未连接'))));
  const users = el('textarea', { name: 'users', rows: 3, placeholder: '每行一个数字 ID', 'aria-describedby': 'user-help' }, policy.userIds.join('\n'));
  const form = el('form', { class: 'stack' },
    el('fieldset', { class: 'card form-card' }, el('legend', null, '允许整个群回复'),
      groupRows.length ? el('div', { class: 'choices' }, ...groupRows) : el('p', { class: 'muted' }, '请先在「推送目标」连接群聊。')),
    el('div', { class: 'card form-card' }, el('label', { class: 'field' }, el('strong', null, '允许指定用户回复'), users,
      el('small', { id: 'user-help' }, '这些用户可以在所有已订阅目标中回复。'))),
    el('button', { class: 'button primary', type: 'submit' }, '保存回写权限'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    const fields = new FormData(form);
    actions.savePolicy(policy.revision, fields.getAll('group'), users.value.split(/[\s,，]+/).filter(Boolean));
  });
  return [heading('评论回写'),
    data.githubAppReady ? null : el('p', { class: 'notice' }, 'GitHub App 凭据尚未配置。现在可以保存权限。'),
    el('p', { class: 'section-note' }, '回复通知可同步到 GitHub。发送者须设置 Telegram 用户名，并符合任一授权条件。清空两项并保存即可关闭回写。'),
    form].filter(Boolean);
}
