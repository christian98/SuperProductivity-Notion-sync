const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const plugin = require('../plugin.js');
const manifest = require('../manifest.json');

const DB = '11111111-1111-1111-1111-111111111111';
const ME = '22222222-2222-2222-2222-222222222222';
const OTHER = '33333333-3333-3333-3333-333333333333';
const pageId = (n) => `aaaaaaaa-aaaa-aaaa-aaaa-${String(n).padStart(12, '0')}`;
// Without any tasks, the sync assumes that SP has not loaded them yet.
const otherTask = () => ({ id: 'other', title: 'Other', projectId: 'X', isDone: false });
const mapping = (changes) => ({
  notionDbId: DB, spProjectId: 'P', statusProperty: 'Status', statusPropertyType: 'status',
  importStatuses: ['To Do'], completeStatus: 'Done', ...changes,
});

/** A failed request as PluginAPI.request reports it. Without a status, Notion was not reachable. */
const apiError = ({ status, message, code, retryAfter }) =>
  Object.assign(new Error('request failed'), status && {
    status, error: { message, code, additional_data: retryAfter && { retry_after: String(retryAfter) } },
  });

/**
 * In-memory Notion and Super Productivity. Completing a task fires the hook, as in the real app.
 * Pages can have a staleStatus that only the database query returns, as right after a change.
 */
async function setup({ mappings = [mapping()], pages = [], tasks = [], storage = {}, secrets = { notionToken: 'test' } } = {}) {
  const w = { pages: new Map(), tasks, archive: [], secrets, storage, failNext: [], snacks: [], time: 1000000, data: {} };
  let ids = 0;
  w.page = (n, status, title = `Page ${n}`, assignees) => {
    const old = w.pages.get(pageId(n));
    w.pages.set(pageId(n), { status, title, created: old ? old.created : w.time, assignees: assignees || (old && old.assignees) });
  };
  pages.forEach((args) => w.page(...args));
  storage[plugin.CONFIG_KEY] = JSON.stringify({ mappings });

  const toPage = ([id, p], status = p.status) => ({
    id, url: `https://www.notion.so/Page-${id.replace(/-/g, '')}`, in_trash: !!p.trashed, parent: { database_id: DB },
    created_time: new Date(p.created).toISOString(),
    properties: {
      Name: { type: 'title', title: [{ plain_text: p.title }] },
      Status: { type: 'status', status: status ? { name: status } : null },
      Assignee: { type: 'people', people: (p.assignees || []).map((id) => ({ object: 'user', id })) },
    },
  });
  const respond = (route, { method, body: data }) => {
    if (route.endsWith('/query')) {
      const pages = [...w.pages].filter(([, p]) => !p.trashed);
      if (data.filter.timestamp) {
        const since = Date.parse(data.filter.created_time.on_or_after);
        return { results: pages.filter(([, p]) => p.created >= since).map((entry) => toPage(entry)) };
      }
      const [statuses, assignee] = data.filter.and || [data.filter];
      const wanted = statuses.or.map((f) => (f.status.is_empty ? null : f.status.equals));
      const shown = ([, p]) => p.staleStatus || p.status;
      const isAssigned = ([, p]) => !assignee || (p.assignees || []).includes(assignee.people.contains);
      return {
        results: pages.filter((entry) => wanted.includes(shown(entry)) && isAssigned(entry)).map((entry) => toPage(entry, shown(entry))),
      };
    }
    if (route.startsWith('/databases/')) {
      return {
        properties: { Name: { type: 'title' }, Status: { type: 'status' }, Text: { type: 'rich_text' }, Assignee: { type: 'people' } },
      };
    }
    if (route.startsWith('/users')) {
      return {
        results: [{ object: 'user', id: ME, type: 'person', name: 'Me' }, { object: 'user', id: 'bot', type: 'bot', name: 'Sync' }],
        has_more: false,
      };
    }
    if (method === 'POST' && route === '/pages') {
      if (w.onPush) w.onPush();
      const id = pageId(900 + ++ids);
      const { Status, Name, Assignee } = data.properties;
      const assignees = Assignee && Assignee.people.map((user) => user.id);
      w.pages.set(id, { status: Status.status.name, title: Name.title[0].text.content, body: data, created: w.time, assignees });
      return toPage([id, w.pages.get(id)]);
    }
    const id = route.split('/')[2];
    if (!w.pages.has(id)) throw apiError({ status: 404, message: 'Could not find page' });
    if (method === 'PATCH') w.pages.get(id).status = data.properties.Status.status.name;
    return toPage([id, w.pages.get(id)]);
  };
  const api = {
    request: async (url, options) => {
      assert.ok(manifest.allowedHosts.includes(new URL(url).hostname));
      const route = url.replace('https://api.notion.com/v1', '');
      const failure = w.failNext.shift();
      if (failure) throw apiError(failure);
      const result = respond(route, JSON.parse(JSON.stringify(options)));
      if (w.loseNextPush && route === '/pages' && options.method === 'POST') {
        w.loseNextPush = false;
        throw apiError({}); // Notion created the page, but the answer never arrived
      }
      return result;
    },
    getSecret: async (k) => secrets[k] || null,
    setSecret: async (k, v) => { secrets[k] = v; },
    deleteSecret: async (k) => { delete secrets[k]; },
    loadSyncedData: async (k) => w.data[k] || null,
    persistDataSynced: async (v, k) => {
      if (w.persistFails) throw new Error('Plugin data exceeds maximum size of 256KB');
      w.data[k] = v;
    },
    getTasks: async () => w.tasks.map((t) => ({ ...t })),
    getArchivedTasks: async () => (w.archiveFails ? [] : w.archive), // SP hides load errors like this
    getAllProjects: async () => [{ id: 'P', title: 'Project' }],
    showSnack: (snack) => w.snacks.push(snack.msg),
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
    api,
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

test('other done statuses complete the task and are never set back', async () => {
  const w = await setup({
    mappings: [mapping({ completeStatus: 'Review', doneStatuses: ['Released', 'Done'] })],
    pages: [[1, 'To Do'], [2, 'To Do'], [3, 'To Do']],
  });
  await w.run();
  w.page(1, 'Released'); // finished in Notion without the complete status
  await w.run();
  assert.equal(w.tasks[0].isDone, true);
  assert.equal(w.status(1), 'Released');

  w.page(2, 'Done'); // finished in Notion, then checked off in SP before a sync
  await w.userCompletes(w.tasks[1]);
  await w.run();
  assert.equal(w.status(2), 'Done', 'not set back to the complete status');

  await w.userCompletes(w.tasks[2]);
  assert.equal(w.status(3), 'Review');
  w.page(3, 'Released'); // the review is over
  await w.run();
  await w.run();
  assert.deepEqual(w.tasks.map((t) => t.isDone), [true, true, true]);
  assert.deepEqual([w.status(1), w.status(2), w.status(3)], ['Released', 'Done', 'Released']);
});

test('reopening from another done status works in both directions', async () => {
  const w = await setup({
    mappings: [mapping({ importStatuses: ['To Do', 'Doing'], completeStatus: 'Review', doneStatuses: ['Released'] })],
    pages: [[1, 'Doing'], [2, 'To Do']],
  });
  await w.run();
  w.page(1, 'Released');
  await w.run();
  w.tasks[0].isDone = false;
  await w.run();
  assert.equal(w.status(1), 'Doing', 'reopened in SP: back to the last open status');

  await w.userCompletes(w.tasks[1]);
  w.page(2, 'Released');
  await w.run();
  w.page(2, 'To Do'); // sent back in Notion
  await w.run();
  assert.deepEqual(w.tasks.map((t) => t.isDone), [false, false]);
});

test('an archived task does not set back a page in another done status', async () => {
  const w = await setup({
    mappings: [mapping({ completeStatus: 'Review', doneStatuses: ['Released'] })],
    pages: [[1, 'To Do'], [2, 'To Do']],
  });
  await w.run();
  w.page(1, 'Released');
  w.archive.push({ ...w.tasks.shift(), isDone: true });
  await w.run();
  assert.equal(w.status(1), 'Released');
});

test('push is skipped when its default status counts as done', async () => {
  const w = await setup({
    mappings: [mapping({ doneStatuses: ['Backlog'], pushNewTasks: true, pushSince: 500, defaultPushStatus: 'Backlog' })],
    tasks: [{ id: 'new', title: 'New', projectId: 'P', isDone: false, created: 600 }],
  });
  assert.match(await w.run(), /Push skipped: the default status is also a done or the delete status/);
  assert.equal(w.pages.size, 0);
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
  w.failNext.push({ status: 429 });
  await w.run();
  assert.equal(w.tasks.length, 1);
  w.page(1, 'Done');
  w.failNext.push({ status: 400, message: 'Could not find status' });
  assert.match(await w.run(), /Could not find status/);
  assert.equal(w.tasks[0].isDone, false);
});

test('Notion errors: the wait from Notion is used, a blocked token is not retried', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  const start = w.time;
  w.failNext.push({ status: 429, retryAfter: 30 });
  await w.run();
  assert.ok(w.time - start >= 30000);
  assert.equal(w.tasks.length, 1);
  w.failNext.push({ status: 429, code: 'public_api_request_blocked', message: 'Blocked' });
  assert.match(await w.run(), /Notion 429: Blocked/);
});

test('an open copy of a completed task stays open', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  await w.run();
  await w.userCompletes(w.tasks[0]);
  const done = w.tasks.shift();
  w.archive.push(done);
  // The next instance of a repeated task, a duplicate or a task restored from the archive.
  w.tasks.push({ id: 'copy', title: done.title, notes: done.notes, projectId: 'P', isDone: false });
  for (let i = 0; i < 3; i++) await w.run();
  assert.equal(w.tasks[0].isDone, false);
  assert.equal(w.status(1), 'Done');
  w.page(1, 'To Do'); // reopened in Notion: from now on, the copy follows the page
  await w.run();
  await w.userCompletes(w.tasks[0]);
  assert.equal(w.status(1), 'Done');
});

test('notes typed while a page is created are kept', async () => {
  const w = await setup({
    mappings: [mapping({ pushNewTasks: true, pushSince: 500, defaultPushStatus: 'Backlog' })],
    tasks: [{ id: 'new', title: 'New', projectId: 'P', isDone: false, created: 600, notes: 'first' }],
  });
  w.onPush = () => { w.tasks[0].notes = 'first, then more'; };
  await w.run();
  assert.match(w.tasks[0].notes, /^first, then more\n\n---\n\n\[Open in Notion\]/);
});

test('a task completed offline and archived completes its page, in any status', async () => {
  const w = await setup({
    mappings: [mapping(), mapping({ spProjectId: 'Q', importStatuses: ['Later'], completeStatus: 'Finished' })],
    pages: [[1, 'Later']],
  });
  await w.run();
  w.tasks.push(otherTask());
  w.page(1, 'In Progress');
  await w.run();
  w.failNext.push({});
  await w.userCompletes(w.tasks[0]);
  w.archive.push(w.tasks.shift());
  await w.run();
  assert.equal(w.status(1), 'Finished', 'with the complete status of the task\'s own mapping');
});

test('an archive that cannot be loaded does not lose a completion', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  await w.run();
  w.tasks.push(otherTask());
  w.failNext.push({});
  await w.userCompletes(w.tasks[0]);
  w.archive.push(w.tasks.shift());
  w.archiveFails = true;
  await w.run();
  w.archiveFails = false;
  await w.run();
  assert.equal(w.status(1), 'Done');
});

test('a failed lookup of lost links does not import duplicates', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  await w.run();
  w.data = {};
  w.failNext.push({});
  await w.run();
  assert.equal(w.tasks.length, 1);
  w.page(1, 'Done');
  await w.run();
  assert.equal(w.tasks[0].isDone, true, 'the task is linked again');
});

test('a page back from the trash in another status is still completed', async () => {
  const w = await setup({ pages: [[1, 'To Do'], [2, 'To Do']] });
  await w.run();
  for (const n of [1, 2]) w.pages.get(pageId(n)).trashed = true;
  await w.run();
  for (const n of [1, 2]) w.page(n, 'In Progress');
  await w.userCompletes(w.tasks[0]);
  assert.equal(w.status(1), 'Done', 'by the hook');
  w.failNext.push({});
  await w.userCompletes(w.tasks[1]);
  await w.run();
  assert.equal(w.status(2), 'In Progress', 'checked at most once an hour');
  w.time += 60 * 60 * 1000;
  await w.run();
  assert.equal(w.status(2), 'Done', 'by the hourly check');
});

test('a push without an answer does not create the page twice', async () => {
  const w = await setup({
    mappings: [mapping({ importStatuses: ['To Do', 'Backlog'], pushNewTasks: true, pushSince: 500, defaultPushStatus: 'Backlog' })],
    tasks: [{ id: 'new', title: 'New', projectId: 'P', isDone: false, created: 600 }],
  });
  w.loseNextPush = true;
  assert.match(await w.run(), /Push failed: Notion is not reachable/);
  await w.run();
  await w.run();
  assert.equal(w.pages.size, 1);
  assert.equal(w.tasks.length, 1, 'the page is not imported as a new task either');
  assert.match(w.tasks[0].notes, /Open in Notion/);
});

test('reopening never sets a status that now completes or deletes the task', async () => {
  const w = await setup({ mappings: [mapping({ importStatuses: ['To Do', 'Waiting'] })], pages: [[1, 'Waiting']] });
  await w.run();
  await w.userCompletes(w.tasks[0]);
  await w.sync.uiActions.saveConfig({ mappings: [mapping({ deleteStatus: 'Waiting' })] });
  w.tasks[0].isDone = false;
  await w.run();
  await w.run();
  assert.equal(w.status(1), 'To Do');
  assert.deepEqual(w.tasks.map((t) => t.isDone), [false]);
});

test('a second mapping for the same database and project is skipped', async () => {
  const w = await setup({
    mappings: [mapping(), mapping({ importStatuses: ['Later'], completeStatus: 'Finished' })],
    pages: [[1, 'To Do'], [2, 'Later']],
  });
  assert.match(await w.run(), /Mapping 2 skipped: same database and project as mapping 1/);
  assert.deepEqual(w.tasks.map((t) => t.title), ['Page 1']);
});

test('the delete status does not delete a task that was completed and reopened since', async () => {
  const w = await setup({ mappings: [mapping({ deleteStatus: 'Trash' })], pages: [[1, 'To Do']] });
  await w.run();
  await w.userCompletes(w.tasks[0]);
  w.page(1, 'Trash');
  w.tasks[0].isDone = false;
  await w.run();
  await w.run();
  assert.equal(w.tasks.length, 1);
});

test('a query that still shows the old status does not reopen a completed task', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  await w.run();
  await w.userCompletes(w.tasks[0]);
  w.pages.get(pageId(1)).staleStatus = 'To Do';
  await w.run();
  assert.equal(w.tasks[0].isDone, true);
});

test('a page whose task was deleted is imported again into a new project', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  w.archive.push({ id: 'older', isDone: true });
  await w.run();
  w.tasks.push(otherTask());
  w.tasks.shift();
  await w.run();
  await w.run();
  assert.deepEqual(w.tasks.map((t) => t.title), ['Other'], 'not imported again into the same project');
  await w.sync.uiActions.saveConfig({ mappings: [mapping({ spProjectId: 'Q' })] });
  await w.run();
  assert.deepEqual(w.tasks.map((t) => [t.title, t.projectId]), [['Other', 'X'], ['Page 1', 'Q']]);
});

test('the assignee filter imports only pages assigned to the person', async () => {
  const w = await setup({
    mappings: [mapping({ assigneeProperty: 'Assignee', assigneeId: ME })],
    pages: [[1, 'To Do', 'Mine', [ME, OTHER]], [2, 'To Do', 'Theirs', [OTHER]], [3, 'To Do', 'Nobody\'s']],
  });
  await w.run();
  assert.deepEqual(w.tasks.map((t) => t.title), ['Mine']);
  w.page(1, 'To Do', 'Mine', [OTHER]); // reassigned: the task stays as it is, and so does the page
  await w.run();
  await w.run();
  assert.deepEqual(w.tasks.map((t) => [t.title, t.isDone]), [['Mine', false]]);
  assert.equal(w.status(1), 'To Do');
});

test('a mapping that filters by assignee without a person is skipped', async () => {
  const w = await setup({ mappings: [mapping({ assigneeProperty: 'Assignee' })], pages: [[1, 'To Do', 'Mine', [ME]]] });
  assert.match(await w.run(), /Mapping 1 skipped: no person selected for the assignee filter/);
  assert.equal(w.tasks.length, 0);
});

test('pages pushed with the assignee filter are assigned to the person', async () => {
  const w = await setup({
    mappings: [mapping({
      assigneeProperty: 'Assignee', assigneeId: ME, importStatuses: ['To Do', 'Backlog'],
      pushNewTasks: true, pushSince: 500, defaultPushStatus: 'Backlog',
    })],
    tasks: [{ id: 'new', title: 'New', projectId: 'P', isDone: false, created: 600 }],
  });
  await w.run();
  await w.run();
  assert.deepEqual([...w.pages.values()].map((p) => p.assignees), [[ME]]);
  assert.equal(w.tasks.length, 1, 'the pushed page is linked, not imported again');
});

test('the panel can choose from the people of the workspace, without bots', async () => {
  const w = await setup();
  assert.deepEqual(await w.sync.uiActions.listUsers(), [{ id: ME, name: 'Me' }]);
});

test('links that cannot be saved do not create duplicates', async () => {
  const w = await setup({
    mappings: [mapping({ pushNewTasks: true, pushSince: 500, defaultPushStatus: 'Backlog' })],
    pages: [[1, 'To Do']],
    tasks: [{ id: 'new', title: 'New', projectId: 'P', isDone: false, created: 600 }],
  });
  w.persistFails = true;
  await w.run();
  assert.match(await w.run(), /Links not saved/);
  assert.equal(w.pages.size, 2);
  assert.equal(w.tasks.length, 2);
});

test('automatic syncs report a new problem once, and being offline never', async () => {
  const w = await setup({ pages: [[1, 'To Do']] });
  w.failNext.push({});
  assert.match(await w.run(), /not reachable/);
  assert.deepEqual(w.snacks, []);
  for (let i = 0; i < 2; i++) {
    w.failNext.push({ status: 401, message: 'API token is invalid.' });
    await w.run();
  }
  assert.deepEqual(w.snacks, ['Notion sync: Notion 401: API token is invalid.']);
});

test('the panel API never returns the token and drops unknown config fields', async () => {
  const w = await setup({ secrets: { notionToken: 'secret-value' } });
  const { uiActions } = w.sync;
  await uiActions.saveConfig({ notionToken: 'secret-value', mappings: [mapping()] });
  assert.ok(!JSON.stringify([await uiActions.getConfig(), w.storage]).includes('secret-value'));
});

test('the token of the original plugin is moved out of local storage', async () => {
  const legacy = () => ({ notion_sync_config: JSON.stringify({ notionToken: 'old-secret', syncFrequency: 2 }) });
  const moved = await setup({ secrets: {}, storage: legacy() });
  assert.equal(moved.secrets.notionToken, 'old-secret', 'used if no token is saved yet');
  assert.equal((await moved.sync.uiActions.getConfig()).hasToken, true);
  assert.deepEqual(JSON.parse(moved.storage.notion_sync_config), { syncFrequency: 2 });
  const kept = await setup({ storage: legacy() });
  assert.equal(kept.secrets.notionToken, 'test', 'a saved token is kept');
  assert.ok(!kept.storage.notion_sync_config.includes('old-secret'));
});

test('saving the frequency never undoes mappings saved at the same time', async () => {
  const w = await setup();
  const { uiActions } = w.sync;
  await uiActions.saveConfig({ syncFrequency: 1, mappings: [mapping({ importStatuses: ['To Do', 'Later'] })] });
  assert.deepEqual(await uiActions.saveFrequency(5), { syncFrequency: 5 });
  const saved = JSON.parse(w.storage[plugin.CONFIG_KEY]);
  assert.equal(saved.syncFrequency, 5);
  assert.deepEqual(saved.mappings.map((m) => m.importStatuses), [['To Do', 'Later']]);
});

test('the panel can only call the listed actions', async () => {
  const handle = plugin.createMessageHandler({ getConfig: async () => 'config' }, Promise.resolve());
  assert.equal(await handle({ action: 'getConfig' }), 'config');
  for (const message of [undefined, {}, { action: 'toString' }]) await assert.rejects(handle(message), /Unknown action/);
});

test('text is split without loss and without breaking emoji', () => {
  const text = 'a'.repeat(1999) + '😀' + 'b'.repeat(3000);
  const parts = plugin.toRichText(text).map((t) => t.text.content);
  assert.equal(parts.join(''), text);
  assert.ok(parts.every((p) => p.length <= 2000 && p.isWellFormed()));
});

test('manifest and panel follow the plugin rules', () => {
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(manifest.allowedHosts, ['api.notion.com']);
  assert.deepEqual(manifest.dataSharing.flatMap((d) => d.hosts), manifest.allowedHosts);
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(html));
});
