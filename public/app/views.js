import { button, element as el, eventLabels, icon, targetTypes } from './dom.js';

export function heading(title, action) {
  return el('header', { class: 'section-heading' }, el('h1', null, title), action);
}

function list(items, fallback) {
  return items.length ? el('div', { class: 'group' }, ...items) : el('p', { class: 'empty' }, fallback);
}

const targetIcons = { channel: 'speakerphone', group: 'users', supergroup: 'users', private: 'message-circle' };

function targetCard(target, count, actions) {
  const summary = el('button', { type: 'button', class: 'card-summary', 'aria-label': `管理 ${target.title}` },
    icon(targetIcons[target.type]), el('span', { class: 'summary-text' }, el('strong', null, target.title),
      el('small', null, `${targetTypes[target.type]} · ${target.enabled ? `${count} 个订阅` : '已停用'}`)),
    el('span', { class: 'chevron' }, icon('chevron-right')));
  summary.addEventListener('click', () => actions.editTarget(target));
  const receive = Boolean(target.receive_prereleases);
  const toggle = el('button', { type: 'button', class: 'release-row', role: 'switch', 'aria-checked': String(receive),
    'aria-label': `${target.title} 接收预发布` }, el('span', null, '接收预发布'),
    el('span', { class: 'switch', 'aria-hidden': 'true' }));
  toggle.addEventListener('click', () => actions.togglePre(target, !receive));
  return el('article', { class: 'target-card' }, summary, target.enabled ? toggle : null);
}

export function showTargets(data, actions) {
  const counts = new Map();
  for (const item of data.subscriptions) counts.set(item.chat_id, (counts.get(item.chat_id) ?? 0) + 1);
  const cards = data.targets.map(target => targetCard(target, counts.get(target.chat_id) ?? 0, actions));
  return [
    heading('推送目标', button('添加', actions.addTarget, 'button tonal', icon('plus'))),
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
    return el('article', { class: 'repo-card' },
      el('div', { class: 'repo-summary' }, summary, button('编辑', () => actions.editSubscription(row), 'button quiet')),
      el('div', { class: 'tags' }, ...row.events.map(event => el('span', { class: 'tag' }, eventLabels[event] ?? event))));
  });
  const add = button('添加', () => actions.addSubscription(filter.value), 'button tonal', icon('plus'));
  add.disabled = !active.length;
  return [heading('仓库订阅', add), el('div', { class: 'target-filter' }, filter, icon('chevron-down')),
    list(cards, '这个范围内还没有仓库订阅。')];
}
