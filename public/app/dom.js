export function element(tag, attributes, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes ?? {})) {
    if (value === false || value == null) continue;
    node.setAttribute(name, value === true ? '' : value);
  }
  node.append(...children.filter(child => child != null));
  return node;
}

export function button(text, onClick, className = 'button') {
  const control = element('button', { type: 'button', class: className }, text);
  control.addEventListener('click', onClick);
  return control;
}

export const targetTypes = { private: '私聊', group: '群组', supergroup: '群组', channel: '频道' };
export const eventLabels = {
  issues: 'Issue', pr: 'Pull request', commits: '提交', release: 'Release', comments: 'PR 评论',
  reviews: '代码审查', actions: 'Actions', stars: 'Star', forks: 'Fork',
};
