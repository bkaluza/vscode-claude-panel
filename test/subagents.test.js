const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const transcripts = require('../transcripts');
const subagents = require('../subagents');

const SID = '0f2c3d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const dirs = [];
test.after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const T = (hms) => Date.parse(`2026-03-02T${hms}.000Z`);
const NOW = T('10:21:00');

// When each agent's files were last written (the fixture's timestamps say when things were reported).
const MTIMES = {
  a01done: '10:05:00',
  a02fail: '10:06:00',
  a03fg: '10:07:00',
  a04run: '10:20:00', // still writing
  a05stop: '10:09:00',
  a06resumed: '10:30:00', // written long after its completion: resumed
  a07parent: '10:25:00',
  a08child: '10:15:00',
  a09child: '10:24:00',
  a10nested: '10:22:00', // nested, resumed after its parent finished: its last completion is in the session
  a11ended: '10:18:00', // ended on its final reply, no completion notice
  a12quiet: '10:05:00', // running, silent since
};

/** A copy of the fixture project with file times set, and the session read the way extension.js reads it. */
async function setup(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-agents-'));
  dirs.push(dir);
  fs.cpSync(path.join(__dirname, 'fixtures', 'agents'), dir, { recursive: true });
  const sub = path.join(dir, SID, 'subagents');
  for (const [id, hms] of Object.entries(MTIMES)) {
    for (const f of [`agent-${id}.jsonl`, `agent-${id}.meta.json`]) fs.utimesSync(path.join(sub, f), T(hms) / 1000, T(hms) / 1000);
  }
  const file = path.join(dir, `${SID}.jsonl`);
  extra?.(sub, file);
  fs.utimesSync(file, T('10:11:01') / 1000, T('10:11:01') / 1000);
  const info = await transcripts.readSession(file, new Map());
  return { dir, sessions: new Map([[SID, info]]) };
}

async function agentsOf(sessions, live) {
  subagents.get(SID); // the panel asks for a session before update() reads it
  await subagents.update(sessions, live, NOW);
  return Object.fromEntries(subagents.get(SID).map((a) => [a.id, a]));
}

test('scanText collects notifications and foreground results, not "launched" results', () => {
  const info = {};
  const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'agents', `${SID}.jsonl`), 'utf8');
  // In two appended chunks, as readSession would see them.
  const mid = text.indexOf('\n', text.indexOf('toolu_03Fg')) + 1;
  subagents.scanText(info, text.slice(0, mid));
  assert.equal(info.toolDone, undefined); // the foreground call has no result yet
  subagents.scanText(info, text.slice(mid));
  assert.deepEqual([...info.agentDone.keys()].sort(), ['a01done', 'a02fail', 'a06resumed', 'a10nested']);
  assert.deepEqual(info.agentDone.get('a02fail'), { at: T('10:06:00'), status: 'failed' });
  assert.deepEqual([...info.toolDone.keys()], ['toolu_03Fg']);
  assert.equal(info.toolDone.get('toolu_03Fg'), T('10:07:00'));
  assert.ok(info.agentCalls.has('toolu_04Run')); // launched, still waiting for its notification
});

test('while the session runs: running, done, failed, stopped, resumed, nested', async () => {
  const { sessions } = await setup();
  const a = await agentsOf(sessions, new Map([[SID, { sessionId: SID, startedAt: T('10:00:00') }]]));
  const states = Object.fromEntries(Object.entries(a).map(([id, x]) => [id, x.state]));
  assert.deepEqual(states, {
    a01done: 'done', // <task-notification> completed
    a02fail: 'failed', // <task-notification> failed
    a03fg: 'done', // foreground: its Agent tool_result
    a04run: 'run', // launched, nothing reported, Claude still running
    a05stop: 'stopped', // meta says stoppedByUser
    a06resumed: 'run', // completed, then written again well after
    a07parent: 'run',
    a08child: 'done', // nested: completion is in the parent agent's transcript
    a09child: 'run',
    a10nested: 'done',
    a11ended: 'done',
    a12quiet: 'run',
  });
  assert.equal(a.a08child.depth, 2);
  assert.equal(a.a01done.depth, 1);
  assert.equal(a.a01done.desc, 'Map payment call sites');
  assert.equal(a.a01done.type, 'Explore');
  assert.equal(a.a01done.start, T('10:01:02')); // first timestamp of its transcript
  assert.equal(a.a01done.end, T('10:05:00'));
  assert.equal(a.a04run.end, 0);
  assert.equal(a.a04run.activity, 'Reading migrate.sql'); // from its own transcript, while it runs
  assert.equal(a.a09child.activity, 'Thinking…');
  assert.equal(a.a10nested.end, T('10:22:01'));
  assert.equal(a.a11ended.end, T('10:18:00'));
  assert.equal(a.a12quiet.activity, 'Quiet for 16m · Running npm run load-test');
  assert.equal(a.a01done.activity, undefined);
  // Running first, then most recently finished.
  const order = subagents.get(SID).map((x) => x.id);
  assert.deepEqual(order.slice(5), ['a10nested', 'a11ended', 'a08child', 'a05stop', 'a03fg', 'a02fail', 'a01done']);
  assert.equal(subagents.transcript(SID, 'a04run').endsWith(path.join('subagents', 'agent-a04run.jsonl')), true);
  assert.equal(subagents.transcript(SID, '../x'), undefined);
});

test('after the session exits: nothing is running any more', async () => {
  const { sessions } = await setup();
  const a = await agentsOf(sessions, new Map());
  assert.equal(a.a04run.state, 'stopped'); // its Claude process is gone without telling anyone
  assert.equal(a.a04run.end, T('10:20:00'));
  assert.equal(a.a07parent.state, 'stopped');
  assert.equal(a.a09child.state, 'stopped');
  assert.equal(a.a06resumed.state, 'done');
  assert.equal(a.a06resumed.end, T('10:30:00')); // resumed: its last write, not the old completion
  assert.equal(a.a01done.state, 'done');
  assert.equal(a.a02fail.state, 'failed');
  assert.equal(a.a08child.state, 'done');
});

test('agents written before this Claude process started are not running', async () => {
  const { sessions } = await setup();
  const a = await agentsOf(sessions, new Map([[SID, { sessionId: SID, startedAt: T('11:00:00') }]]));
  assert.equal(a.a04run.state, 'stopped');
  assert.equal(a.a09child.state, 'stopped');
});

// Two Workflow runs: one finished (its completion notice is in the session), one still going.
function addWorkflows(sub, file) {
  const line = (o) => JSON.stringify({ isSidechain: false, sessionId: SID, parentUuid: 'x', ...o }) + '\n';
  for (const [run, task, name, at] of [
    ['wf_done-001', 'wdone1', 'audit-payments', '10:02:00'],
    ['wf_live-002', 'wlive2', 'review-mr', '10:10:30'],
  ]) {
    const result = { status: 'async_launched', taskId: task, taskType: 'local_workflow', workflowName: name, runId: run };
    fs.appendFileSync(file, line({ timestamp: `2026-03-02T${at}.000Z`, type: 'user', toolUseResult: result, message: { role: 'user', content: 'Workflow launched in background.' } }));
  }
  const note = '<task-notification>\n<task-id>wdone1</task-id>\n<status>completed</status>\n</task-notification>';
  fs.appendFileSync(file, line({ timestamp: '2026-03-02T10:11:00.000Z', type: 'user', message: { role: 'user', content: note } }));
  const agents = {
    'wf_done-001': { w1a: ['10:03:00', 'scan:api', 'result'], w1b: ['10:04:00', 'scan:db', 'result'] },
    'wf_live-002': { w2a: ['10:12:00', 'review:ui', 'result'], w2b: ['10:20:00', 'verify:ui', ''] },
  };
  for (const [run, list] of Object.entries(agents)) {
    const d = path.join(sub, 'workflows', run);
    fs.mkdirSync(d, { recursive: true });
    const journal = ['{"type":"launched"}'];
    for (const [id, [hms, label, end]] of Object.entries(list)) {
      fs.writeFileSync(path.join(d, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'workflow-subagent', description: label, spawnDepth: 1 }));
      fs.writeFileSync(path.join(d, `agent-${id}.jsonl`), `{"isSidechain":true,"agentId":"${id}","type":"user","timestamp":"2026-03-02T${hms}.000Z"}\n`);
      fs.utimesSync(path.join(d, `agent-${id}.jsonl`), T(hms) / 1000, T(hms) / 1000);
      journal.push(JSON.stringify({ type: 'started', agentId: id, label, phase: label.split(':')[0] }));
      if (end) journal.push(JSON.stringify({ type: end, agentId: id, result: 'ok' }));
    }
    fs.writeFileSync(path.join(d, 'journal.jsonl'), journal.join('\n') + '\n');
  }
}

test('workflow runs: one row each, their agents right under it', async () => {
  const { sessions } = await setup(addWorkflows);
  const live = new Map([[SID, { sessionId: SID, startedAt: T('10:00:00') }]]);
  const a = await agentsOf(sessions, live);
  assert.deepEqual(
    ['wf_done-001', 'wf_live-002'].map((id) => [a[id].desc, a[id].state, a[id].workflow]),
    [['audit-payments', 'done', true], ['review-mr', 'run', true]]
  );
  assert.equal(a['wf_done-001'].end, T('10:11:00')); // its completion notice
  assert.equal(a['wf_live-002'].phase, 'verify');
  assert.deepEqual([a.w1a.state, a.w1b.state, a.w2a.state, a.w2b.state], ['done', 'done', 'done', 'run']);
  assert.equal(a.w2b.wf, 'wf_live-002');
  assert.equal(a.w2b.depth, 2);
  const order = subagents.get(SID).map((x) => x.id);
  const at = order.indexOf('wf_live-002');
  assert.deepEqual(order.slice(at, at + 3), ['wf_live-002', 'w2b', 'w2a']);
  assert.ok(subagents.transcript(SID, 'w2b').endsWith(path.join('workflows', 'wf_live-002', 'agent-w2b.jsonl')));
  // Once the session's Claude is gone, the unfinished run and its agent are stopped.
  const after = await agentsOf(sessions, new Map());
  assert.deepEqual([after['wf_live-002'].state, after.w2b.state, after['wf_done-001'].state], ['stopped', 'stopped', 'done']);
});

// One more run, written as a test wants it: { agentId: [start hms, journal entries after "started"] }.
function addRun(run, task, at, list, extraJournal = []) {
  return (sub, file) => {
    addWorkflows(sub, file);
    const line = (o) => JSON.stringify({ isSidechain: false, sessionId: SID, parentUuid: 'x', ...o }) + '\n';
    const result = { status: 'async_launched', taskId: task, taskType: 'local_workflow', workflowName: run, runId: run };
    fs.appendFileSync(file, line({ timestamp: `2026-03-02T${at}.000Z`, type: 'user', toolUseResult: result, message: { role: 'user', content: 'Workflow launched in background.' } }));
    const d = path.join(sub, 'workflows', run);
    fs.mkdirSync(d, { recursive: true });
    const journal = [];
    for (const [id, [hms, after]] of Object.entries(list)) {
      fs.writeFileSync(path.join(d, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'workflow-subagent', description: id, spawnDepth: 1 }));
      fs.writeFileSync(path.join(d, `agent-${id}.jsonl`), `{"isSidechain":true,"agentId":"${id}","type":"user","timestamp":"2026-03-02T${hms}.000Z"}\n`);
      fs.utimesSync(path.join(d, `agent-${id}.jsonl`), T(hms) / 1000, T(hms) / 1000);
      journal.push(JSON.stringify({ type: 'started', agentId: id, key: id }));
      for (const e of after) journal.push(JSON.stringify({ agentId: id, key: id, ...e }));
    }
    fs.writeFileSync(path.join(d, 'journal.jsonl'), [...journal, ...extraJournal].join('\n') + '\n');
  };
}

const LIVE = () => new Map([[SID, { sessionId: SID, startedAt: T('10:00:00') }]]);

test('workflow journal: only a result or a failure means an agent has returned; started again, it runs again', async () => {
  const { sessions } = await setup(
    addRun('wf_strict-003', 'wstr3', '10:13:00', {
      p1: ['10:14:00', [{ type: 'progress' }, { type: 'message', text: 'half way' }]],
      p2: ['10:14:30', [{ type: 'result', result: 'ok' }, { type: 'started' }]],
      p3: ['10:15:00', [{ type: 'failed' }]],
      p4: ['10:15:30', [{ type: 'result', result: 'ok' }]],
    }, ['{"type":"result"}', 'not json', '"a string"'])
  );
  const a = await agentsOf(sessions, LIVE());
  assert.deepEqual([a.p1.state, a.p2.state, a.p3.state, a.p4.state], ['run', 'run', 'failed', 'done']);
  assert.equal(a['wf_strict-003'].state, 'run');
});

test('workflow run: starts at its launch, however often its journal is written; no "0 agents" row needed', async () => {
  const { sessions, dir } = await setup(addRun('wf_new-004', 'wnew4', '10:16:00', {}));
  const a = await agentsOf(sessions, LIVE());
  assert.equal(a['wf_new-004'].start, T('10:16:00'));
  assert.equal(subagents.get(SID).filter((x) => x.wf === 'wf_new-004').length, 0);
  const journal = path.join(dir, SID, 'subagents', 'workflows', 'wf_new-004', 'journal.jsonl');
  fs.appendFileSync(journal, '{"type":"started","agentId":"zz","key":"zz"}\n');
  fs.utimesSync(journal, T('10:20:30') / 1000, T('10:20:30') / 1000);
  const b = await agentsOf(sessions, LIVE());
  assert.equal(b['wf_new-004'].start, T('10:16:00'));
});

test('workflow run: at most 100 of its agents, the newest', async () => {
  const many = {};
  for (let i = 0; i < 104; i++) many[`m${String(i).padStart(3, '0')}`] = [`10:${String(10 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`, [{ type: 'result' }]];
  const { sessions } = await setup(addRun('wf_big-005', 'wbig5', '10:09:00', many));
  await agentsOf(sessions, LIVE());
  const kids = subagents.get(SID).filter((x) => x.wf === 'wf_big-005');
  assert.equal(kids.length, 100);
  assert.ok(!kids.some((x) => ['m000', 'm001', 'm002', 'm003'].includes(x.id))); // the oldest four left out
});

// A session folder copied (or restored, synced, touched) at 10:40:00 and resumed a moment later: every file's mtime
// is the copy's, after the entries it holds.
function copiedAt(dir, hms) {
  const walk = (d) =>
    fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else fs.utimesSync(p, T(hms) / 1000, T(hms) / 1000);
    });
  walk(path.join(dir, SID));
}
const RESUMED = () => new Map([[SID, { sessionId: SID, startedAt: T('10:40:01') + 500 }]]);

test('a copied session: agents that finished before the copy are not running, whatever their files\' mtime', async () => {
  const { dir, sessions } = await setup();
  copiedAt(dir, '10:40:00');
  const a = await agentsOf(sessions, RESUMED());
  assert.deepEqual(Object.values(a).filter((x) => x.state === 'run').map((x) => x.id), []);
  assert.deepEqual([a.a01done.state, a.a02fail.state, a.a06resumed.state, a.a04run.state], ['done', 'failed', 'done', 'stopped']);
  assert.equal(a.a01done.end, T('10:05:00')); // its completion, not the copy
  assert.equal(a.a04run.end, T('10:20:00')); // its last entry, not the copy
});

test('a copied session: an agent written to after the resume runs again', async () => {
  const { dir, sessions } = await setup();
  copiedAt(dir, '10:40:00');
  const f = path.join(dir, SID, 'subagents', 'agent-a01done.jsonl');
  fs.appendFileSync(f, JSON.stringify({ isSidechain: true, agentId: 'a01done', type: 'user', message: { role: 'user', content: 'Synthetic: once more' }, timestamp: '2026-03-02T10:40:05.000Z' }) + '\n');
  fs.utimesSync(f, T('10:40:05') / 1000, T('10:40:05') / 1000);
  const a = await agentsOf(sessions, RESUMED());
  assert.equal(a.a01done.state, 'run');
  assert.equal(a.a02fail.state, 'failed');
});

test('a copied session: a workflow run is judged by its journal\'s last entry time when entries have one', async () => {
  const stamped = ['{"type":"note","timestamp":"2026-03-02T10:16:30.000Z"}'];
  const { dir, sessions } = await setup(addRun('wf_old-006', 'wold6', '10:16:00', {}, stamped));
  copiedAt(dir, '10:40:00');
  const a = await agentsOf(sessions, RESUMED());
  assert.equal(a['wf_old-006'].state, 'stopped');
  // without times in its journal, its mtime is all there is: as before
  const { dir: d2, sessions: s2 } = await setup(addRun('wf_bare-007', 'wbare7', '10:16:00', {}));
  copiedAt(d2, '10:40:00');
  const b = await agentsOf(s2, RESUMED());
  assert.equal(b['wf_bare-007'].state, 'run');
});
