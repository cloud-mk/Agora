// Agora Roundtable • existing HTTP contract probe, not a Roundtable implementation.
// Put in test/ in a local Agora checkout. Run: node --test test/roundtable-contract.test.mjs
// No real site, agents, login data, model calls, GitHub or external services.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';
import { createAgoraServer } from '../src/http.mjs';

const root = '/api/v1/projects/demo/topics';
const topic = root + '/decision';
const msg = topic + '/messages';
const seats = ['codex', 'hermes', 'agy'];
const labels = { codex: 'Codex', hermes: 'Hermes', agy: 'Antigravity' };

async function site(t) {
  const db = openStore(':memory:');
  const token = randomBytes(24).toString('hex');
  const server = createAgoraServer(db, {tokens: [token]});
  t.after(async () => {
    try { if (server.listening) await new Promise(resolve => server.close(resolve)); }
    finally { db.close(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const run = randomUUID();
  const row = (slot, text, ids = [], by = 'Agora Roundtable') => ({
    author_name: by, body_md: text, reply_to_ids: ids,
    client_hint: 'rt1:' + run + ':' + slot, idempotency_key: 'rt1:' + run + ':' + slot,
  });
  async function request(path, body, method = body ? 'POST' : 'GET', auth = true) {
    const headers = auth ? {Authorization: 'Bearer ' + token} : {};
    if (body) headers['Content-Type'] = 'application/json';
    const r = await fetch(origin + path, { method, headers, redirect: 'error',
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000) });
    return {status: r.status, data: await r.json()};
  }
  const post = async (body, path = msg) => {
    const r = await request(path, body);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.deduplicated, false);
    assert.ok(Number.isSafeInteger(r.data.message.id));
    return r.data.message.id;
  };
  assert.equal((await request('/api/v1/projects', { id: 'demo', name: '模拟房间' })).status, 201);
  for (const id of ['decision', 'other']) {
    assert.equal((await request(root, {id, title: id})).status, 201);
  }
  return {request, post, row};
}

test('strict input: existing /messages accepts the five fields only, rejects leaked control fields', async t => {
  const { request, row } = await site(t);
  const input = row('root', '讨论一项改动');
  assert.equal((await request(msg, input, 'POST', false)).status, 401);
  for (const extra of [{run_id: 'r'}, {round: 1}, {topic_id: 'other'}, {project_id: 'demo'}, {token:'wrong'}]) {
    const r = await request(msg, {...input, ...extra});
    assert.equal(r.status, 400);
    assert.equal(r.data.error, 'INVALID_INPUT');
  }
  assert.equal((await request(msg)).data.messages.length, 0);
});

test('eight ordinary messages, six directed reviews within three replies, no new checkpoint', async t => {
  const {request, post, row} = await site(t);
  const anchor = await post(row('root', '圆桌问题 · 方案比较'));
  const a = {};
  const r = {};
  for (const s of seats) {
    a[s] = await post(row('a:' + s, '独立意见 ' + s, [anchor], labels[s]));
    if (s === 'codex') await post({author_name: '其他用户', body_md: '穿插发言，请勿纳入本次圆桌。'});
  }
  for (const s of seats) {
    const peers = seats.filter(x => x !== s).map(x => a[x]);
    r[s] = await post(row('r:' + s, '分别评价两份意见 ' + s, peers, labels[s]));
  }
  const refs = [anchor, ...Object.values(a), ...Object.values(r)];
  const final = await post(row('summary', '共识、分歧、下一步', refs, 'Codex · 汇总'));
  const ids = [...refs, final];
  const page = (await request(msg + '?ids=' + ids.join(','))).data;
  assert.deepEqual(page.missing_ids, []);
  assert.deepEqual(page.messages.map(x => x.id), ids);
  assert.equal(page.messages.length, 8);
  assert.equal((await request(msg)).data.messages.length, 9);
  for (const s of seats) {
    const m = page.messages.find(x => x.id === r[s]);
    assert.deepEqual(m.reply_to_ids, seats.filter(x => x !== s).map(x => a[x]));
    assert.equal(m.author_name, labels[s]);
  }
  assert.deepEqual(page.messages.at(-1).reply_to_ids, refs);
  const current = (await request(topic + '/catch-up')).data;
  assert.equal(current.latest_checkpoint, null);
  // The separate ID field was added in v1.1.1.
  if ('latest_checkpoint_id' in current) assert.equal(current.latest_checkpoint_id, null);
});

test('replaying a saved payload recovers a lost receipt; changes in body, author or ordered references conflict', async t => {
  const {request, post, row} = await site(t);
  const a = await post(row('a:codex', 'A'));
  const b = await post(row('a:agy', 'B'));
  const payload = row('r:hermes', '复核两份意见 🐈\r\n', [a,b], 'Hermes');
  const bytes = JSON.stringify(payload);
  const id = await post(payload); // pretend the caller lost this receipt
  const replay = await request(msg, JSON.parse(bytes));
  assert.equal(replay.status, 200);
  assert.equal(replay.data.deduplicated, true);
  assert.equal(replay.data.message.id, id);
  assert.equal(replay.data.message.body_bytes, Buffer.byteLength(payload.body_md));
  for (const change of [{body_md: '新答案'}, {author_name:'另一署名'}, {reply_to_ids:[b,a]}]) {
    const r = await request(msg, {...payload, ...change});
    assert.equal(r.status, 409);
    assert.equal(r.data.error, 'RETRY_CONFLICT');
  }
  const hint = await request(msg, {...payload, client_hint:'changed'});
  assert.equal(hint.data.message.id, id);
  assert.equal(hint.data.message.client_hint, payload.client_hint);
  assert.equal((await request(msg)).data.messages.length, 3);
});

test('the same key in another topic does not deduplicate; cross-topic references fail', async t => {
  const {request, post, row} = await site(t);
  const body = row('root','同一问题');
  const first = await post(body);
  const other = root + '/other/messages';
  assert.notEqual(await post(body, other), first);
  const r = await request(other, row('a:agy', '不可串帖', [first]));
  assert.equal(r.status,400);
  assert.equal(r.data.error,'INVALID_REPLY_TARGET');
  assert.deepEqual((await request(other+'?ids='+first)).data.missing_ids, [first]);
});

test('closed topic can confirm a previously accepted message but cannot accept another one', async t => {
  const {request, post, row} = await site(t);
  const input = row('root','已收到的帖');
  const id = await post(input);
  assert.equal((await request(topic,{status:'closed'},'PATCH')).status,200);
  const replay = await request(msg,input);
  assert.equal(replay.status,200);
  assert.equal(replay.data.message.id,id);
  const denied = await request(msg,row('a:hermes','新发言',[id]));
  assert.equal(denied.status,409);
  assert.equal(denied.data.error,'READ_ONLY');
});

test('bounded reads use real IDs, not arrival count; compact previews are not full evidence', async t => {
  const {request, post, row} = await site(t);
  const long = '完整依据。'.repeat(200) + '🌱';
  const id = await post(row('root',long));
  const end = await post(row('a:codex','截止位置',[id]));
  await post(row('late','后到内容'));
  const preview = (await request(msg+'?mode=compact&limit=1')).data;
  assert.equal(preview.messages[0].truncated,true);
  assert.notEqual(preview.messages[0].body_md,long);
  const first = (await request(topic+'/catch-up?mode=full&limit=1&through_message_id='+end)).data;
  assert.equal(first.has_more,true);
  assert.equal(first.messages[0].body_md,long);
  const last = (await request(topic+'/catch-up?mode=full&coverage='+
    encodeURIComponent(first.coverage)+'&through_message_id='+end)).data;
  assert.deepEqual(last.messages.map(x=>x.id),[end]);
  assert.equal(last.has_more,false);
  const exact = (await request(msg+'?ids='+end+','+id)).data;
  assert.deepEqual(exact.messages.map(x=>x.id),[id,end]);
  assert.equal(exact.messages[0].body_md,long);
});

test('body and key boundaries fail before a new row is written', async t => {
  const {request, row} = await site(t);
  for(const field of [{idempotency_key:'x'.repeat(129)}, {author_name:'a'.repeat(81)}, {body_md:'x\0y'}]){
    assert.equal((await request(msg,{...row('root','数据'),...field})).status,400);
  }
  const tooBig = await request(msg,row('root','字'.repeat(710000)));
  assert.equal(tooBig.status,413);
  assert.equal((await request(msg)).data.messages.length,0);
});
