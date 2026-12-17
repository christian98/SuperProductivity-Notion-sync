const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const plugin = require('../plugin.js');
const manifest = require('../manifest.json');

const DB = '11111111-1111-1111-1111-111111111111';
const pageId = (n) => `aaaaaaaa-aaaa-aaaa-aaaa-${String(n).padStart(12, '0')}`;
const mapping = (changes) => ({
  notionDbId: DB, spProjectId: 'P', statusProperty: 'Status', statusPropertyType: 'status',
  importStatuses: ['To Do'], completeStatus: 'Done', ...changes,
});

/** In-memory Notion and Super Productivity. Completing a task fires the hook, as in the real app. */
async function setup({ mappings = [mapping()], pages = [], tasks = [], storage = {}, secrets = { notionToken: 'test' } } = {}) {
  const w = { pages: new Map(), tasks, archive: [], secrets, storage, requests: [], failNext: [], time: 1000000, data: {} };
  let ids = 0;
  w.page = (n, status, title = `Page ${n}`) => w.pages.set(pageId(n), { status, title });
  pages.forEach((args) => w.page(...args));
  storage[plugin.CONFIG_KEY] = JSON.stringify({ mappings });

  const toPage = ([id, p]) => ({
    id, url: `https://www.notion.so/Page-${id.replace(/-/g, '')}`, in_trash: !!p.trashed, parent: { database_id: DB },
    properties: {
      Name: { type: 'title', title: [{ plain_text: p.title }] },
      Status: { type: 'status', status: p.status ? { name: p.status } : null },
    },
  });
  const respond = (url, { method, body }) => {
    const route = url.replace('https://api.notion.com/v1', '');
    const data = body && JSON.parse(body);
    if (route.endsWith('/query')) {
      const wanted = data.filter.or.map((f) => (f.status.is_empty ? null : f.status.equals));
      return { results: [...w.pages].filter(([, p]) => !p.trashed && wanted.includes(p.status)).map(toPage) };
    }
    if (route.startsWith('/databases/')) {
      return { properties: { Name: { type: 'title' }, Status: { type: 'status' }, Text: { type: 'rich_text' } } };
    }
    if (method === 'POST' && route === '/pages') {
      const id = pageId(900 + ++ids);
      w.pages.set(id, { status: data.properties.Status.status.name, title: data.properties.Name.title[0].text.content, body: data });
      return toPage([id, w.pages.get(id)]);
    }
    const id = route.split('/')[2];
    if (method === 'PATCH') w.pages.get(id).status = data.properties.Status.status.name;
    return toPage([id, w.pages.get(id)]);
  };
  const fetchFn = async (url, options) => {
    w.requests.push(`${options.method} ${url.replace('https://api.notion.com/v1', '')}`);
    const failure = w.failNext.shift();
    const status = failure ? failure.status : 200;
    const result = failure ? { message: failure.message } : respond(url, options);
    return { ok: status === 200, status, headers: { get: () => (failure || {}).retryAfter || null }, json: async () => result };
  };

  const api = {
    getSecret: async (k) => secrets[k] || null,
    setSecret: async (k, v) => { secrets[k] = v; },
    deleteSecret: async (k) => { delete secrets[k]; },
    loadSyncedData: async (k) => w.data[k] || null,
    persistDataSynced: async (v, k) => { w.data[k] = v; },
    getTasks: async () => w.tasks.map((t) => ({ ...t })),
    getArchivedTasks: async () => w.archive,
    getAllProjects: async () => [{ id: 'P', title: 'Project' }],
    showSnack() {},
    addTask: async (t) => {
      assert.equal(t.isIgnoreShortSyntax, true, 'titles from Notion must not be parsed as short syntax');
      const task = { id: `t${++ids}`, isDone: false, created: w.time, title: t.title, notes: t.notes, projectId: t.projectId };
      w.tasks.push(task);
      return task.id;
    },
    updateTask: async (id, changes) => {
      const task = w.tasks.find((t) => t.id === id);
      Object.assign(task, changes);
      if (changes.isDone) await w.sync.onTaskComplete({ task: { ...task } });
    },
    deleteTask: async (id) => { w.tasks = w.tasks.filter((t) => t.id !== id); },
  };
  w.sync = plugin.createNotionSync({
    api, fetchFn,
    storage: { getItem: (k) => storage[k] ?? null, setItem: (k, v) => { storage[k] = v; } },
    sleep: async (ms) => { w.time += ms; },
    now: () => w.time,
  });
  await w.sync.init();
  w.run = () => w.sync.runSync();
  w.status = (n) => w.pages.get(pageId(n)).status;
  w.userCompletes = (task) => api.updateTask(task.id, { isDone: true });
  return w;
}

test('a status outside the import statuses does not complete the task', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  await w.run();
  w.page(1, 'In Progress');
  await w.run();
  await w.run();
  assert.equal(w.tasks[0].isDone, false);
  assert.equal(w.status(1), 'In Progress');
});

test('two mappings on one database do not complete each other', async () => {
  const w = await setup({
    mappings: [mapping(), mapping({ spProjectId: 'Q', importStatuses: ['In Progress'] })],
    pages: [[1, 'To Do'], [2, 'In Progress']],
  });
  await w.run();
  await w.run();
  assert.deepEqual(w.tasks.map((t) => [t.projectId, t.isDone]), [['P', false], ['Q', false]]);
  assert.deepEqual([w.status(1), w.status(2)], ['To Do', 'In Progress']);
});

test('a page is imported once, with an unchanged title', async () => {
  const w = await setup({ pages: [[1, 'To Do', 'Fix login #urgent']] });
  await w.run();
  await w.run();
  assert.deepEqual(w.tasks.map((t) => t.title), ['Fix login #urgent']);
});

test('completing works in both directions', async () => {
  const w = await setup({ pages: [[1, 'To Do'], [2, 'To Do']] });
  await w.run();
  await w.userCompletes(w.tasks[0]);
  assert.equal(w.status(1), 'Done');
  w.page(2, 'Done');
  await w.run();
  assert.equal(w.tasks[1].isDone, true);
});

test('a completion that failed while offline is sent with the next sync', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  await w.run();
  w.failNext.push({ status: 400, message: 'offline' });
  await w.userCompletes(w.tasks[0]);
  assert.equal(w.status(1), 'To Do');
  await w.run();
  assert.equal(w.status(1), 'Done');
});

test('reopening works in both directions', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  await w.run();
  await w.userCompletes(w.tasks[0]);
  await w.run();
  w.page(1, 'To Do');
  await w.run();
  assert.equal(w.tasks[0].isDone, false, 'reopened in Notion');
  await w.userCompletes(w.tasks[0]);
  await w.run();
  w.tasks[0].isDone = false;
  await w.run();
  assert.equal(w.status(1), 'To Do', 'reopened in SP');
  assert.equal(w.tasks[0].isDone, false);
});

test('a task deleted in SP is not imported again', async () => {
  const w = await setup({ pages: [[1, 'To Do'], [2, 'To Do']] });
  await w.run();
  w.tasks.shift();
  await w.run();
  await w.run();
  assert.equal(w.tasks.length, 1);
});

test('archived tasks: an unsent completion is sent, a reopened page is imported again', async () => {
  const w = await setup({ pages: [[1, 'To Do'], [2, 'To Do']] });
  await w.run();
  w.archive.push({ ...w.tasks.shift(), isDone: true });
  await w.run();
  assert.equal(w.status(1), 'Done');
  assert.equal(w.tasks.length, 1);
  w.page(1, 'To Do');
  await w.run();
  assert.equal(w.tasks.length, 2);
});

test('the delete status deletes the task, even if it is also an import status', async () => {
  const w = await setup({ mappings: [mapping({ importStatuses: ['To Do', 'Trash'], deleteStatus: 'Trash' })], pages: [[1, 'To Do']] });
  await w.run();
  w.page(1, 'Trash');
  await w.run();
  await w.run();
  assert.equal(w.tasks.length, 0);
});

test('a page in the Notion trash leaves the task alone', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  await w.run();
  w.pages.get(pageId(1)).trashed = true;
  await w.run();
  assert.equal(w.tasks[0].isDone, false);
});

test('"won\'t do" tasks are not completed in Notion', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  await w.run();
  Object.assign(w.tasks[0], { isDone: true, doneOn: 5, wontDoOn: 5 });
  await w.run();
  assert.equal(w.status(1), 'To Do');
});

test('push: only new main tasks, once, with complete notes', async () => {
  const notes = 'x'.repeat(4500);
  const w = await setup({
    mappings: [mapping({ pushNewTasks: true, pushSince: 500, defaultPushStatus: 'Backlog', pushNotesMapping: 'Text' })],
    tasks: [
      { id: 'old', title: 'Old', projectId: 'P', isDone: false, created: 100 },
      { id: 'new', title: 'New', projectId: 'P', isDone: false, created: 600, notes },
      { id: 'sub', title: 'Sub', projectId: 'P', isDone: false, created: 600, parentId: 'new' },
    ],
  });
  await w.run();
  await w.run();
  const created = [...w.pages.values()];
  assert.deepEqual(created.map((p) => [p.title, p.status]), [['New', 'Backlog']]);
  assert.equal(created[0].body.properties.Text.rich_text.map((t) => t.text.content).join(''), notes);
  assert.equal(w.tasks.find((t) => t.id === 'new').isDone, false);
});

test('lost links are restored from the notes instead of importing duplicates', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  await w.run();
  w.data = {};
  await w.run();
  assert.equal(w.tasks.length, 1);
});

test('Notion errors: 429 is retried, a failed query changes nothing', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  w.failNext.push({ status: 429, retryAfter: '2' });
  await w.run();
  assert.equal(w.tasks.length, 1);
  w.page(1, 'Done');
  w.failNext.push({ status: 400, message: 'Could not find status' });
  assert.match(await w.run(), /Could not find status/);
  assert.equal(w.tasks[0].isDone, false);
});

test('the panel API never returns the token and drops unknown config fields', async () => {
  const w = await setup({ secrets: { notionToken: 'secret-value' } });
  const { uiActions } = w.sync;
  await uiActions.saveConfig({ notionToken: 'secret-value', mappings: [mapping()] });
  assert.ok(!JSON.stringify([await uiActions.getConfig(), w.storage]).includes('secret-value'));
});

test('messages are only accepted from the own panel', async () => {
  const answers = [];
  const frame = (id) => {
    const contentWindow = { postMessage: (m) => answers.push([id, m.result]) };
    return { contentWindow, getAttribute: () => id };
  };
  const own = frame(plugin.PLUGIN_ID);
  const other = frame('other-plugin');
  const doc = { querySelectorAll: () => [own, other] };
  const handle = plugin.createMessageHandler(doc, { getConfig: async () => 'config' }, Promise.resolve());
  const data = { type: 'NOTION_SYNC_REQUEST', id: 1, action: 'getConfig' };
  await handle({ data, source: { postMessage: () => answers.push('foreign window') } });
  await handle({ data, source: other.contentWindow });
  await handle({ data, source: null });
  await handle({ data, source: own.contentWindow });
  assert.deepEqual(answers, [[plugin.PLUGIN_ID, 'config']]);
});

test('text is split without loss and without breaking emoji', () => {
  const text = 'a'.repeat(1999) + '😀' + 'b'.repeat(3000);
  const parts = plugin.toRichText(text).map((t) => t.text.content);
  assert.equal(parts.join(''), text);
  assert.ok(parts.every((p) => p.length <= 2000 && p.isWellFormed()));
});

test('manifest, plugin ID and panel stay consistent', () => {
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  assert.equal(manifest.id, plugin.PLUGIN_ID);
  assert.deepEqual(manifest.allowedHosts, ['api.notion.com']);
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(html));
});
