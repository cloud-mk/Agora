const $ = id => document.getElementById(id);
const base = '/api/v1/projects';
const drafts = new Map();
let project, topic, path, last, first, covered, checkpointId, creating, busy = false;

function say(id, message = '', error = false) {
  $(id).textContent = message;
  $(id).classList.toggle('error', error);
}

function signedIn(on) {
  $('gate').hidden = on;
  $('logout').hidden = $('room').hidden = !on;
}

async function request(url, data, method = 'POST') {
  const response = await fetch(url, data === undefined ? {} : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const value = await response.json();
  if (!response.ok) {
    if (response.status === 401) {
      $('dialog').close();
      signedIn(false);
    }
    const error = new Error(value.message || value.error || '连接失败，请重试。');
    error.code = value.error;
    throw error;
  }
  return value;
}

// Serialize navigation and submissions so a late response cannot cross topics.
async function run(action) {
  if (busy) return;
  busy = true;
  say('notice');
  say('formError');
  const controls = document.querySelectorAll('button,select,input,textarea');
  controls.forEach(el => el.disabled = true);
  try {
    await action();
  } catch (error) {
    const where = $('dialog').open ? 'formError' : 'notice';
    say(where, error.message, true);
    $(where).scrollIntoView({ block: 'nearest' });
  } finally {
    controls.forEach(el => el.disabled = false);
    busy = false;
  }
}

function bind(id, action) {
  const el = $(id);
  el.addEventListener(el.tagName === 'FORM' ? 'submit' : 'click', event => {
    event.preventDefault();
    run(action);
  });
}

function node(tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}

function draft() {
  if (!drafts.has(path)) drafts.set(path, { body: '', reply: null });
  return drafts.get(path);
}
function reply(id) {
  draft().reply = id;
  $('reply').hidden = !id;
  say('target', id ? '正在回复 #' + id : '');
  if (id) $('body').focus();
}
$('body').oninput = () => { draft().body = $('body').value; };
$('cancel').onclick = () => reply(null);

function message(m) {
  const article = node('article', '');
  const meta = node('div', '');
  meta.className = 'row';
  meta.append(node('strong', m.author_name), node('small', '#' + m.id),
    node('time', new Date(m.created_at).toLocaleString('zh-CN')));
  if (m.reply_to_ids.length) meta.append(node('small', '回复 #' + m.reply_to_ids.join('、#')));
  if (!$('compose').hidden) {
    const button = node('button', '回复 #' + m.id);
    button.className = 'link';
    button.onclick = () => reply(m.id);
    meta.append(button);
  }
  // Treat submitted Markdown, including inline HTML, as literal text.
  const body = node('div', m.body_md);
  body.className = 'raw';
  article.append(meta, body);
  return article;
}

function append(page) {
  if (page.messages.length) {
    first ??= page.messages[0].id;
    $('messages').append(...page.messages.map(message));
    $('history').hidden = true;
  }
  last = page.next_after_id;
  $('more').hidden = !page.has_more;
  $('refresh').hidden = page.has_more;
}

async function loadNewMessages() {
  let page;
  try { page = await request(path + '/messages?after_message_id=' + last); }
  catch (error) {
    if (error.code !== 'READ_POSITION_RESET') throw error;
    draft().reply = null;
    await openTopic(topic.id);
    return { reset: true };
  }
  const minutesChanged = page.latest_checkpoint_id !== checkpointId;
  if (minutesChanged) await openTopic(topic.id);
  else append(page);
  return { page, minutesChanged };
}

async function next() {
  const { page, minutesChanged, reset } = await loadNewMessages();
  if (reset) say('result', '本议题已清空，已重新载入；未发送的正文保留，旧回复对象已取消。');
  else if (minutesChanged) say('result', '纪要已更新，已重新载入。');
  else if (!page.messages.length) say('result', '已读到最新发言。');
}

async function earlier() {
  try {
    // Include the checkpoint message itself when there are no newer messages.
    const anchor = first ?? covered;
    const tail = first ? [] : (await request(path + '/messages?ids=' + anchor)).messages;
    const page = await request(path + '/messages?before_message_id=' + anchor);
    const rows = [...page.messages, ...tail];
    $('messages').prepend(...rows.map(message));
    if (rows.length) $('history').hidden = true;
    first = rows[0]?.id ?? first;
    $('older').hidden = !page.has_older;
    if (first) say('older', '加载更早发言（< #' + first + '）');
  } catch (error) {
    if (error.code !== 'READ_POSITION_RESET') throw error;
    draft().reply = null;
    await openTopic(topic.id);
    say('result', '本议题已清空，已重新载入；未发送的正文保留，旧回复对象已取消。');
  }
}

async function openTopic(id) {
  const url = base + '/' + project.id + '/topics/' + id;
  let page = await request(url + '/catch-up');
  const info = page.topic;
  const checkpoint = page.latest_checkpoint;
  const latestCheckpointId = page.latest_checkpoint_id;
  let summary = checkpoint?.summary_md ?? '';
  while (page.latest_checkpoint?.summary_has_more) {
    page = await request(url + '/catch-up?coverage=' + encodeURIComponent(page.coverage));
    summary += page.latest_checkpoint.summary_md;
  }
  const saved = drafts.get(url);
  let staleReply = false;
  if (saved?.reply && !page.messages.some(m => m.id === saved.reply)) {
    const original = await request(url + '/messages?ids=' + saved.reply);
    if (original.missing_ids.includes(saved.reply)) {
      saved.reply = null;
      staleReply = true;
    }
  }
  topic = info;
  checkpointId = latestCheckpointId;
  path = url;
  first = undefined;
  covered = checkpoint?.covered_through_message_id;
  $('empty').hidden = true;
  $('discussion').hidden = false;
  $('compose').hidden = info.status !== 'open' || project.status !== 'active';
  $('export').href = path + '/export.md?include_checkpoints=true';
  say('title', info.title);
  say('context', info.context);
  say('sourceIssue', info.github_issue_url ? '关联需求 Issue：' + info.github_issue_url : '本议题未关联需求 Issue。');
  $('archiveIssue').value = info.archive_issue_url ?? '';
  $('developmentBranch').value = info.development_branch ?? '';
  $('currentPr').value = info.github_pr_url ?? '';
  $('archiveDestination').value = info.archive_destination ?? '';
  $('minutes').hidden = !checkpoint;
  say('summary', summary);
  $('source').hidden = !checkpoint?.github_url.startsWith('https://github.com/');
  if (!$('source').hidden) $('source').href = checkpoint.github_url;
  $('messages').replaceChildren();
  $('older').hidden = !covered;
  say('older', covered ? '加载纪要前发言（≤ #' + covered + '）' : '加载更早发言');
  $('history').hidden = !(covered && !page.messages.length && !page.has_more);
  say('history', covered ? '截至 #' + covered + ' 的发言已归档至纪要，点击「加载纪要前发言」可展开原文。' : '');
  $('body').value = draft().body;
  reply(draft().reply);
  for (const item of $('topics').children) item.setAttribute('aria-current', String(item.dataset.id === id));
  append(page);
  say('result', $('compose').hidden ? '议题已关闭，仅可阅读。' : !last ? '还没有发言。' : '');
  if (staleReply) say('result', '原回复对象已不存在，已取消回复；正文草稿保留。');
}

async function openProject(id, selectedTopic) {
  const url = base + '/' + id;
  const [{ project: info }, { topics }] = await Promise.all([request(url), request(url + '/topics')]);
  project = info;
  topic = path = undefined;
  $('project').value = id;
  $('newTopic').hidden = false;
  say('description', info.description);
  $('discussion').hidden = true;
  $('empty').hidden = false;
  say('empty', topics.length ? '请选择议题。' : '还没有议题，点击「新建议题」开始。');
  $('topics').replaceChildren(...topics.map(t => {
    const item = node('button', t.title);
    item.dataset.id = t.id;
    item.append(node('small', t.id + (t.status === 'closed' ? ' · 已关闭' : '')));
    item.onclick = () => run(() => openTopic(t.id));
    return item;
  }));
  if (topics.length) await openTopic(selectedTopic ?? topics[0].id);
}

async function enter(selectedProject, selectedTopic, entry) {
  const { projects, archive_repository } = entry ?? await request(base);
  signedIn(true);
  $('archiveRepo').value = archive_repository ?? '';
  $('project').replaceChildren(...projects.map(p => new Option(p.name + ' · ' + p.id, p.id)));
  $('project').hidden = $('newTopic').hidden = !projects.length;
  if (projects.length) {
    const match = projects.find(p => p.id === selectedProject);
    await openProject(match?.id ?? projects[0].id, match && selectedTopic);
  } else {
    project = topic = path = undefined;
    $('topics').replaceChildren();
    say('description');
    $('discussion').hidden = true;
    $('empty').hidden = false;
    say('empty', '还没有活跃项目，点击「新建项目」开始。');
  }
}

$('project').onchange = () => {
  const selected = $('project').value;
  $('project').value = project?.id ?? '';
  run(() => openProject(selected));
};
bind('login', async () => {
  const password = $('login').elements.password.value;
  $('login').reset();
  await request('/login', { password });
  await enter(project?.id, topic?.id);
});
bind('logout', async () => {
  await request('/logout', {});
  location.replace('/');
});
bind('refresh', next);
bind('more', next);
bind('older', earlier);
bind('archiveSettings', async () => {
  await request('/api/v1/archive-settings', { github_repo: $('archiveRepo').value.trim() || null });
  say('notice', '已保存默认归档仓库，已有纪要位置保持不变。归档前仍需核对 GitHub 权限。');
});
bind('archiveBinding', async () => {
  const fields = {
    archive_issue_url: $('archiveIssue').value.trim() || null,
    development_branch: $('developmentBranch').value.trim() || null,
    github_pr_url: $('currentPr').value.trim() || null,
    archive_destination: $('archiveDestination').value || null,
  };
  // Send changed fields only, so a branch edit can invalidate a stale PR choice.
  const changed = Object.fromEntries(Object.entries(fields).filter(([key, value]) => value !== topic[key]));
  if (!Object.keys(changed).length) return say('result', '纪要位置没有变化。');
  await request(path, changed, 'PATCH');
  await openTopic(topic.id);
  say('result', '已保存本议题的纪要位置；尚未归档。');
});
bind('compose', async () => {
  const item = draft();
  const content = {
    author_name: $('author').value.trim(), body_md: $('body').value,
    reply_to_ids: item.reply ? [item.reply] : [],
  };
  if (!content.author_name || !content.body_md.trim()) throw new Error('请填写署名和正文。');
  const signature = JSON.stringify(content);
  if (item.signature !== signature) {
    item.key = crypto.randomUUID();
    item.signature = signature;
  }
  let result;
  try { result = await request(path + '/messages', { ...content, idempotency_key: item.key }); }
  catch (error) {
    if (error.code === 'INVALID_REPLY_TARGET' && item.reply) {
      reply(null);
      error.message = '原回复对象已不存在，本次未发表；已取消回复，正文草稿保留，请检查后重试。';
    }
    throw error;
  }
  drafts.delete(path);
  $('body').value = '';
  reply(null);
  const receipt = (result.deduplicated ? '已确认原发言 #' : '已发表 #') + result.message.id;
  say('result', receipt);
  const { page, minutesChanged, reset } = await loadNewMessages();
  if (reset) say('result', receipt + ' · 议题清空后已重新载入。');
  else if (minutesChanged) say('result', receipt + ' · 纪要已更新。');
  else if (page.has_more) $('result').append(' · 仍有发言未加载，请继续加载。');
});

function showForm(kind) {
  creating = kind;
  $('create').reset();
  say('formTitle', kind === 'project' ? '新建项目' : '新建议题');
  say('nameLabel', kind === 'project' ? '项目名称' : '议题标题');
  say('formError');
  $('dialog').showModal();
}
$('newProject').onclick = () => showForm('project');
$('newTopic').onclick = () => showForm('topic');
$('close').onclick = () => $('dialog').close();
bind('create', async () => {
  const fields = $('create').elements;
  const name = fields.namedItem('name').value.trim();
  const id = fields.namedItem('id').value.trim() || crypto.randomUUID().slice(0, 8);
  const context = fields.namedItem('context').value;
  const isProject = creating === 'project';
  await request(isProject ? base : base + '/' + project.id + '/topics',
    isProject ? { id, name, description: context } : { id, title: name, context });
  $('dialog').close();
  if (isProject) await enter(id);
  else await openProject(project.id, id);
});

run(async () => {
  const session = await fetch(base);
  if (session.ok) await enter(undefined, undefined, await session.json());
  else if (session.status !== 401) throw new Error('无法读取项目，请刷新重试。');
});
