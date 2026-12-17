// =========================================================================
// NOTION SYNC PLUGIN - background part
//
// Runs inside the Super Productivity window. Owns the Notion token, all
// Notion requests and the sync. The side panel (index.html) only talks to it
// through the small message API at the bottom of this file.
// =========================================================================

const PLUGIN_ID = 'notion-two-way-sync';
const CONFIG_KEY = 'notion_two_way_sync_config';
const TOKEN_SECRET_KEY = 'notionToken';
const LINKS_DATA_KEY = 'links';

const NOTION_API = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';
const REQUEST_GAP_MS = 350; // Notion allows 180 requests per minute on most plans
const REQUEST_TIMEOUT_MS = 30000;
const MAX_RETRIES = 3;
const MAX_TEXT_LENGTH = 2000; // Notion limit per rich text item
const MAX_RICH_TEXT_ITEMS = 100; // Notion limit per rich text array
const MAX_PAGES_PER_LIST = 50;
const MAX_BACKGROUND_CHECKS = 20; // per database and sync
const MAX_LOG_LINES = 300;

const EMPTY_STATUS = '__EMPTY__';
const PAGE_BODY = '__PAGE_BODY__';
const UNAVAILABLE = '__UNAVAILABLE__'; // page is in the trash or no longer shared

// --- IDs -----------------------------------------------------------------

function normalizeId(id) {
  const hex = String(id || '').replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return String(id || '');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function notionLink(page) {
  return `[Open in Notion](${page.url})`;
}

// Fallback if the stored links are lost, e.g. after reinstalling the plugin.
function pageIdFromNotes(notes) {
  const link = /\[Open in Notion\]\((https:\/\/[^)\s?#]+)/.exec(notes || '');
  const id = link && /([0-9a-f]{32})$/i.exec(link[1].replace(/-/g, ''));
  return id ? normalizeId(id[1]) : null;
}

// --- Notion values ---------------------------------------------------------

function plainText(richText) {
  return (richText || []).map((t) => t.plain_text).join('');
}

function pageTitle(page) {
  const prop = Object.values(page.properties || {}).find((p) => p.type === 'title');
  return (prop && plainText(prop.title).trim()) || 'Untitled';
}

/** Status name, EMPTY_STATUS if blank, undefined if the property does not exist. */
function readStatus(page, propertyName) {
  const prop = (page.properties || {})[propertyName];
  if (!prop || (prop.type !== 'status' && prop.type !== 'select')) return undefined;
  return prop[prop.type] ? prop[prop.type].name : EMPTY_STATUS;
}

function statusValue(type, status) {
  return { [type]: status === EMPTY_STATUS ? null : { name: status } };
}

function statusFilter(mapping) {
  const type = mapping.statusPropertyType === 'select' ? 'select' : 'status';
  return {
    or: mapping.importStatuses.map((status) => ({
      property: mapping.statusProperty,
      [type]: status === EMPTY_STATUS ? { is_empty: true } : { equals: status },
    })),
  };
}

function propertyToText(prop) {
  if (!prop) return '';
  const value = prop[prop.type];
  if (value === null || value === undefined) return '';
  switch (prop.type) {
    case 'title':
    case 'rich_text':
      return plainText(value);
    case 'select':
    case 'status':
      return value.name;
    case 'multi_select':
      return value.map((v) => v.name).join(', ');
    case 'date':
      return value.end ? `${value.start} - ${value.end}` : value.start;
    case 'checkbox':
      return value ? 'Yes' : 'No';
    case 'number':
    case 'url':
    case 'email':
    case 'phone_number':
      return String(value);
    default:
      return '';
  }
}

function blocksToMarkdown(blocks) {
  let md = '';
  for (const block of blocks) {
    const content = block[block.type] || {};
    const text = plainText(content.rich_text);
    if (block.type === 'divider') md += '---\n\n';
    else if (!text) continue;
    else if (/^heading_\d$/.test(block.type)) md += `${'#'.repeat(Number(block.type.slice(-1)))} ${text}\n\n`;
    else if (block.type === 'bulleted_list_item') md += `- ${text}\n`;
    else if (block.type === 'numbered_list_item') md += `1. ${text}\n`;
    else if (block.type === 'to_do') md += `- [${content.checked ? 'x' : ' '}] ${text}\n`;
    else if (block.type === 'quote') md += `> ${text.replace(/\n/g, '\n> ')}\n\n`;
    else if (block.type === 'code') md += `\`\`\`\n${text}\n\`\`\`\n\n`;
    else md += `${text}\n\n`;
  }
  return md.trim();
}

/** Splits text into rich text items, because Notion rejects items over 2000 characters. */
function toRichText(text) {
  const items = [];
  let start = 0;
  while (start < text.length && items.length < MAX_RICH_TEXT_ITEMS) {
    let end = Math.min(start + MAX_TEXT_LENGTH, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--; // keep emoji intact
    items.push({ type: 'text', text: { content: text.slice(start, end) } });
    start = end;
  }
  return items;
}

// --- Config ----------------------------------------------------------------

function cleanMapping(raw) {
  const str = (key) => (typeof raw[key] === 'string' ? raw[key] : '');
  const statuses = Array.isArray(raw.importStatuses) ? raw.importStatuses : [];
  return {
    notionDbId: str('notionDbId'),
    spProjectId: str('spProjectId'),
    statusProperty: str('statusProperty'),
    statusPropertyType: str('statusPropertyType'),
    importStatuses: statuses.filter((s) => typeof s === 'string'),
    completeStatus: str('completeStatus'),
    deleteStatus: str('deleteStatus'),
    notesMapping: str('notesMapping'),
    pushNewTasks: raw.pushNewTasks === true,
    pushExisting: raw.pushExisting === true,
    pushSince: Number(raw.pushSince) || 0,
    defaultPushStatus: str('defaultPushStatus'),
    pushNotesMapping: str('pushNotesMapping'),
  };
}

/** Keeps known fields only, so the token can never end up in the config. */
function cleanConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const frequency = Math.round(Number(source.syncFrequency)) || 1;
  return {
    syncFrequency: Math.min(60, Math.max(1, frequency)),
    mappings: (Array.isArray(source.mappings) ? source.mappings : [])
      .filter((m) => m && typeof m === 'object')
      .map(cleanMapping),
  };
}

function mappingProblem(mapping) {
  if (!mapping.notionDbId || !mapping.spProjectId) return 'database or project is missing';
  if (!mapping.statusProperty) return 'no status property selected';
  if (!mapping.importStatuses.length) return 'no import status selected';
  return null;
}

// --- Sync decision ---------------------------------------------------------

/** SP's own definition: finished, but deliberately not completed. */
function isWontDo(task) {
  return !!task.isDone && task.wontDoOn != null && task.wontDoOn === task.doneOn;
}

/**
 * Compares both sides with the state after the last sync (`link`) to find out
 * which side changed. A Notion status that is neither an import status nor the
 * complete status never completes a task.
 */
function decideAction({ taskDone, status, link, isActive, completeStatus, deleteStatus }) {
  if (deleteStatus && status === deleteStatus) return taskDone ? 'none' : 'deleteInSp';

  const isComplete = !!completeStatus && status === completeStatus;
  if (taskDone && !isComplete) {
    if (!link.done) return completeStatus ? 'completeInNotion' : 'none';
    return isActive && status !== link.status ? 'reopenInSp' : 'none';
  }
  if (!taskDone && isComplete) {
    return link.done && status === link.status ? 'reopenInNotion' : 'completeInSp';
  }
  return 'none';
}

// --- Sync engine -----------------------------------------------------------

function createNotionSync({ api, fetchFn, storage, sleep, now }) {
  let config = cleanConfig({});
  let token = null;
  // pageId -> { taskId, dbId, status, done, openStatus, gone }
  // status/done: both sides after the last sync. openStatus: where to go back to when reopened.
  let links = {};
  let savedLinks = '{}';
  let currentRun = null;
  let rerunRequested = false;
  let lastSyncAt = 0;
  let nextRequestAt = 0;
  const logLines = [];
  const lastCheckedAt = new Map(); // pageId -> time, for pages outside the import statuses
  const unresolvablePages = new Set();
  // Tasks completed by the user while a sync runs on an older task list.
  const hooksInFlight = new Set();
  let touchedTasks = new Set();

  function log(message) {
    logLines.push(`[${new Date(now()).toISOString()}] ${message}`);
    if (logLines.length > MAX_LOG_LINES) logLines.shift();
  }

  // --- Storage ---

  function loadConfig() {
    try {
      return cleanConfig(JSON.parse(storage.getItem(CONFIG_KEY)));
    } catch (e) {
      log('Stored settings are unreadable, starting with empty ones');
      return cleanConfig({});
    }
  }

  async function init() {
    config = loadConfig();
    token = await api.getSecret(TOKEN_SECRET_KEY);
    await loadLinks();
  }

  async function loadLinks() {
    const raw = await api.loadSyncedData(LINKS_DATA_KEY);
    let parsed = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch (e) {
      log('Stored links are unreadable, rebuilding them from the task notes');
    }
    links = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    savedLinks = JSON.stringify(links);
  }

  async function saveLinks() {
    const json = JSON.stringify(links);
    if (json === savedLinks) return;
    await api.persistDataSynced(json, LINKS_DATA_KEY);
    savedLinks = json;
  }

  // --- Notion requests ---

  async function waitForRequestSlot() {
    const slot = Math.max(now(), nextRequestAt);
    nextRequestAt = slot + REQUEST_GAP_MS;
    const wait = slot - now();
    if (wait > 0) await sleep(wait);
  }

  async function notion(method, endpoint, body) {
    for (let attempt = 0; ; attempt++) {
      await waitForRequestSlot();
      const res = await fetchFn(NOTION_API + endpoint, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Notion-Version': NOTION_VERSION,
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
      });
      if (res.ok) return res.json();

      const canRetry = res.status === 429 || res.status === 529 || (method === 'GET' && res.status >= 500);
      if (canRetry && attempt < MAX_RETRIES) {
        const retryAfter = Number(res.headers.get('Retry-After'));
        const seconds = retryAfter > 0 ? Math.min(retryAfter, 60) : 2 ** attempt;
        log(`Notion answered ${res.status}, retrying in ${seconds}s`);
        await sleep(seconds * 1000);
        continue;
      }
      const details = await res.json().catch(() => ({}));
      const error = new Error(`Notion ${res.status}: ${details.message || 'request failed'}`);
      error.status = res.status;
      throw error;
    }
  }

  async function fetchAllPages(request) {
    let results = [];
    let cursor;
    for (let i = 0; i < MAX_PAGES_PER_LIST; i++) {
      const data = await request(cursor);
      results = results.concat(data.results || []);
      if (!data.has_more) return results;
      cursor = data.next_cursor;
    }
    // A partial list would look like missing pages, so never continue with one.
    throw new Error(`Notion list has more than ${MAX_PAGES_PER_LIST * 100} entries`);
  }

  function queryPages(mapping) {
    return fetchAllPages((cursor) =>
      notion('POST', `/databases/${mapping.notionDbId}/query`, {
        filter: statusFilter(mapping),
        page_size: 100,
        start_cursor: cursor,
      }),
    );
  }

  async function writeStatus(page, mapping, status) {
    const prop = page.properties[mapping.statusProperty];
    await notion('PATCH', `/pages/${page.id}`, {
      properties: { [mapping.statusProperty]: statusValue(prop.type, status) },
    });
  }

  async function listDatabases() {
    const databases = await fetchAllPages((cursor) =>
      notion('POST', '/search', {
        filter: { value: 'database', property: 'object' },
        page_size: 100,
        start_cursor: cursor,
      }),
    );
    return databases.map((db) => ({
      id: db.id,
      title: plainText(db.title) || db.id,
      properties: Object.entries(db.properties || {}).map(([name, prop]) => ({
        name,
        type: prop.type,
        options: ((prop[prop.type] || {}).options || []).map((o) => o.name),
      })),
    }));
  }

  // --- Sync steps ---

  function linksOf(dbId) {
    return Object.entries(links).filter(([, link]) => link.dbId === dbId);
  }

  function groupByDatabase(report) {
    const groups = new Map();
    config.mappings.forEach((mapping, i) => {
      const problem = mappingProblem(mapping);
      if (problem) {
        report.problems.add(`Mapping ${i + 1} skipped: ${problem}`);
        return;
      }
      if (!groups.has(mapping.notionDbId)) groups.set(mapping.notionDbId, []);
      groups.get(mapping.notionDbId).push(mapping);
    });
    return groups;
  }

  function mappingForTask(mappings, task) {
    return mappings.find((m) => m.spProjectId === task.projectId) || mappings[0];
  }

  /** Restores lost links from the Notion link in the task notes. */
  async function restoreLinks(tasks) {
    const linkedTasks = new Set(Object.values(links).map((l) => l.taskId));
    const taskIds = new Set(tasks.map((t) => t.id));

    for (const task of tasks) {
      const pageId = linkedTasks.has(task.id) ? null : pageIdFromNotes(task.notes);
      if (!pageId || unresolvablePages.has(pageId)) continue;
      if (links[pageId] && taskIds.has(links[pageId].taskId)) continue; // copy of a linked task

      let dbId = null;
      try {
        const page = await notion('GET', `/pages/${pageId}`);
        dbId = page.parent && page.parent.database_id;
      } catch (e) {
        log(`Could not look up a linked page: ${e.message}`);
        if (e.status !== 404) continue;
      }
      if (dbId) links[pageId] = { taskId: task.id, dbId: normalizeId(dbId) };
      else unresolvablePages.add(pageId);
    }
  }

  /** Linked tasks that are no longer in the task list: archived or deleted in SP. */
  async function handleMissingTasks(dbId, active, tasksById, report) {
    if (!tasksById.size) return; // SP may not have loaded its tasks yet
    for (const [pageId, link] of linksOf(dbId)) {
      if (tasksById.has(link.taskId)) {
        delete link.gone;
        continue;
      }
      const hit = active.get(pageId);
      if (!hit) {
        delete links[pageId];
        continue;
      }
      if (link.gone) continue;

      const { page, mapping } = hit;
      if (!link.done && mapping.completeStatus) {
        const archived = (await report.getArchivedTasks()).get(link.taskId);
        if (archived && archived.isDone && !isWontDo(archived)) {
          try {
            await writeStatus(page, mapping, mapping.completeStatus);
            Object.assign(link, { done: true, status: mapping.completeStatus });
            active.delete(pageId);
            report.updatedInNotion++;
          } catch (e) {
            report.problems.add(`Update failed: ${e.message}`);
          }
          continue;
        }
      }
      if (link.done && readStatus(page, mapping.statusProperty) !== link.status) {
        delete links[pageId]; // reopened in Notion after the task was archived: import again
      } else {
        link.gone = true; // deleted in SP: do not import it again
      }
    }
  }

  async function buildNotes(page, mapping) {
    let notes = notionLink(page);
    if (mapping.notesMapping === PAGE_BODY) {
      const blocks = await fetchAllPages((cursor) =>
        notion('GET', `/blocks/${page.id}/children?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`),
      );
      const md = blocksToMarkdown(blocks);
      if (md) notes += `\n\n---\n\n${md}`;
    } else if (mapping.notesMapping) {
      const text = propertyToText(page.properties[mapping.notesMapping]);
      if (text) notes += `\n\n---\n\n**${mapping.notesMapping}:**\n${text}`;
    }
    return notes;
  }

  async function importPages(dbId, active, report) {
    for (const [pageId, { page, mapping }] of active) {
      if (links[pageId]) continue;
      try {
        const notes = await buildNotes(page, mapping);
        const taskId = await api.addTask({
          title: pageTitle(page),
          projectId: mapping.spProjectId,
          notes,
          isIgnoreShortSyntax: true,
        });
        const status = readStatus(page, mapping.statusProperty);
        links[pageId] = { taskId, dbId, status, openStatus: status, done: false };
        report.imported++;
      } catch (e) {
        report.problems.add(`Import failed: ${e.message}`);
      }
    }
  }

  /** Pages outside the import statuses need one request each, so spread them over several syncs. */
  function selectPagesToCheck(dbId, mappings, active, tasksById) {
    const urgent = [];
    const background = [];
    for (const [pageId, link] of linksOf(dbId)) {
      const task = tasksById.get(link.taskId);
      if (!task || isWontDo(task) || active.has(pageId)) continue;
      if (link.status === UNAVAILABLE || (task.isDone && link.done)) continue;
      const isSettled =
        link.status !== undefined &&
        !link.done &&
        !task.isDone &&
        !mappings.some((m) => m.importStatuses.includes(link.status));
      (isSettled ? background : urgent).push(pageId);
    }
    background.sort((a, b) => (lastCheckedAt.get(a) || 0) - (lastCheckedAt.get(b) || 0));
    return urgent.concat(background.slice(0, MAX_BACKGROUND_CHECKS));
  }

  async function applyToTask(link, task, changes, newState) {
    const previous = { ...link };
    Object.assign(link, newState); // first, so the TASK_COMPLETE hook knows this came from Notion
    try {
      await api.updateTask(task.id, changes);
    } catch (e) {
      Object.assign(link, { done: previous.done, status: previous.status });
      throw e;
    }
  }

  async function reconcile(mappings, pageId, page, task, report) {
    const link = links[pageId];
    const mapping = mappingForTask(mappings, task);
    if (page.archived || page.in_trash) {
      link.status = UNAVAILABLE; // keep the task, the user decides what happens to it
      return;
    }
    const status = readStatus(page, mapping.statusProperty);
    if (status === undefined) {
      report.problems.add(`Status property "${mapping.statusProperty}" not found in Notion`);
      return;
    }
    const { completeStatus, deleteStatus } = mapping;
    const isFinal = status === completeStatus || status === deleteStatus;
    const isActive = !isFinal && mappings.some((m) => m.importStatuses.includes(status));
    if (touchedTasks.has(task.id)) return;

    const action = decideAction({ taskDone: !!task.isDone, status, link, isActive, completeStatus, deleteStatus });
    if (!isFinal) link.openStatus = status;

    if (action === 'completeInNotion') {
      await writeStatus(page, mapping, completeStatus);
      Object.assign(link, { done: true, status: completeStatus });
      report.updatedInNotion++;
    } else if (action === 'reopenInNotion') {
      const target = link.openStatus || mapping.importStatuses[0];
      await writeStatus(page, mapping, target);
      Object.assign(link, { done: false, status: target });
      report.updatedInNotion++;
    } else if (action === 'completeInSp') {
      await applyToTask(link, task, { isDone: true }, { done: true, status });
      report.updatedInSp++;
    } else if (action === 'reopenInSp') {
      await applyToTask(link, task, { isDone: false }, { done: false, status });
      report.updatedInSp++;
    } else if (action === 'deleteInSp') {
      await api.deleteTask(task.id);
      delete links[pageId];
      report.deletedInSp++;
    } else {
      Object.assign(link, { done: !!task.isDone, status });
    }
  }

  async function reconcileTasks(dbId, mappings, active, tasksById, report) {
    const run = async (pageId, loadPage) => {
      const task = tasksById.get(links[pageId].taskId);
      if (!task || isWontDo(task)) return;
      try {
        await reconcile(mappings, pageId, await loadPage(), task, report);
      } catch (e) {
        if (e.status === 404) links[pageId].status = UNAVAILABLE;
        else report.problems.add(`Update failed: ${e.message}`);
      }
    };

    const toCheck = selectPagesToCheck(dbId, mappings, active, tasksById);
    for (const [pageId, { page }] of active) {
      if (links[pageId]) await run(pageId, async () => page);
    }
    for (const pageId of toCheck) {
      lastCheckedAt.set(pageId, now());
      await run(pageId, () => notion('GET', `/pages/${pageId}`));
    }
  }

  function selectTasksToPush(mapping, tasks) {
    const linkedTasks = new Set(Object.values(links).map((l) => l.taskId));
    return tasks.filter(
      (t) =>
        t.projectId === mapping.spProjectId &&
        !t.isDone &&
        !t.parentId &&
        !linkedTasks.has(t.id) &&
        !pageIdFromNotes(t.notes) &&
        (mapping.pushExisting || (t.created || 0) >= mapping.pushSince),
    );
  }

  async function pushNewTasks(dbId, mapping, tasks, report) {
    if (!mapping.pushNewTasks || !mapping.defaultPushStatus) return;
    if ([mapping.completeStatus, mapping.deleteStatus].includes(mapping.defaultPushStatus)) {
      report.problems.add('Push skipped: the default status is also the complete or delete status');
      return;
    }
    const candidates = selectTasksToPush(mapping, tasks);
    if (!candidates.length) return;

    const { properties } = await notion('GET', `/databases/${dbId}`);
    const titleProperty = Object.keys(properties).find((key) => properties[key].type === 'title');
    const statusType = (properties[mapping.statusProperty] || {}).type;
    if (!titleProperty || !['status', 'select'].includes(statusType)) {
      report.problems.add(`Push skipped: status property "${mapping.statusProperty}" not found in Notion`);
      return;
    }
    const notesTarget = mapping.pushNotesMapping;
    const canPushNotes = notesTarget === PAGE_BODY || (properties[notesTarget] || {}).type === 'rich_text';
    if (notesTarget && !canPushNotes) {
      report.problems.add(`Notes not pushed: "${notesTarget}" is not a text property`);
    }

    for (const task of candidates) {
      try {
        const body = {
          parent: { database_id: dbId },
          properties: {
            [titleProperty]: { title: toRichText(task.title) },
            [mapping.statusProperty]: statusValue(statusType, mapping.defaultPushStatus),
          },
        };
        if (task.notes && canPushNotes) {
          const richText = toRichText(task.notes);
          if (notesTarget === PAGE_BODY) {
            body.children = [{ object: 'block', type: 'paragraph', paragraph: { rich_text: richText } }];
          } else {
            body.properties[notesTarget] = { rich_text: richText };
          }
        }
        const page = await notion('POST', '/pages', body);
        const status = mapping.defaultPushStatus;
        links[normalizeId(page.id)] = { taskId: task.id, dbId, status, openStatus: status, done: false };
        await saveLinks(); // right away, so a later error cannot create the page twice
        report.pushed++;
        const notes = task.notes ? `${task.notes}\n\n---\n\n${notionLink(page)}` : notionLink(page);
        await api.updateTask(task.id, { notes });
      } catch (e) {
        report.problems.add(`Push failed: ${e.message}`);
      }
    }
  }

  async function syncDatabase(dbId, mappings, tasks, report) {
    const active = new Map();
    for (const mapping of mappings) {
      for (const page of await queryPages(mapping)) {
        const status = readStatus(page, mapping.statusProperty);
        const isFinal = status === mapping.completeStatus || status === mapping.deleteStatus;
        if (!isFinal && !active.has(page.id)) active.set(page.id, { page, mapping });
      }
    }
    const tasksById = new Map(tasks.map((t) => [t.id, t]));
    await handleMissingTasks(dbId, active, tasksById, report);
    await importPages(dbId, active, report);
    await reconcileTasks(dbId, mappings, active, tasksById, report);
    for (const mapping of mappings) await pushNewTasks(dbId, mapping, tasks, report);
  }

  function createReport() {
    let archivedTasks = null;
    return {
      imported: 0,
      updatedInSp: 0,
      deletedInSp: 0,
      updatedInNotion: 0,
      pushed: 0,
      problems: new Set(),
      getArchivedTasks: async () => {
        if (!archivedTasks) {
          archivedTasks = new Map((await api.getArchivedTasks()).map((t) => [t.id, t]));
        }
        return archivedTasks;
      },
    };
  }

  async function syncOnce() {
    if (!token) return 'No Notion token saved';
    const report = createReport();
    touchedTasks = new Set(hooksInFlight);
    await loadLinks();
    const groups = groupByDatabase(report);
    if (groups.size) {
      const tasks = (await api.getTasks()).map((t) => ({ ...t }));
      await restoreLinks(tasks);
      for (const [dbId, mappings] of groups) {
        try {
          await syncDatabase(dbId, mappings, tasks, report);
        } catch (e) {
          report.problems.add(e.message);
        } finally {
          await saveLinks();
        }
      }
    }
    const summary =
      `${report.imported} imported, ${report.updatedInSp} updated and ${report.deletedInSp} deleted in SP, ` +
      `${report.updatedInNotion} updated and ${report.pushed} created in Notion`;
    const problems = Array.from(report.problems);
    problems.forEach((p) => log(`Problem: ${p}`));
    return problems.length ? `${summary}. Problems: ${problems.slice(0, 3).join(' | ')}` : summary;
  }

  /** Never runs twice at once. A manual request during a sync starts another one afterwards. */
  function runSync({ isManual = false } = {}) {
    if (currentRun) {
      rerunRequested = rerunRequested || isManual;
      return currentRun;
    }
    currentRun = (async () => {
      let message;
      do {
        rerunRequested = false;
        lastSyncAt = now();
        try {
          message = `Sync finished: ${await syncOnce()}`;
        } catch (e) {
          message = `Sync failed: ${e.message}`;
        }
        log(message);
      } while (rerunRequested);
      return message;
    })().finally(() => {
      currentRun = null;
    });
    return currentRun;
  }

  function runSyncIfDue() {
    if (!token || now() - lastSyncAt < config.syncFrequency * 60000) return null;
    return runSync();
  }

  /** Completes the Notion page as soon as the user checks off a task. */
  async function onTaskComplete(payload) {
    const task = payload && payload.task;
    if (!token || !task) return;
    const entry = Object.entries(links).find(([, link]) => link.taskId === task.id);
    if (!entry || entry[1].done || entry[1].status === UNAVAILABLE) return;
    const [pageId, { dbId }] = entry;
    const mappings = config.mappings.filter((m) => m.notionDbId === dbId && !mappingProblem(m));
    if (!mappings.length) return;
    const mapping = mappingForTask(mappings, task);
    if (!mapping.completeStatus) return;

    touchedTasks.add(task.id);
    hooksInFlight.add(task.id);
    try {
      const page = await notion('GET', `/pages/${pageId}`);
      const status = readStatus(page, mapping.statusProperty);
      if (status === undefined || page.archived || page.in_trash) return; // reported by the next sync
      if (status !== mapping.completeStatus) await writeStatus(page, mapping, mapping.completeStatus);
      if (links[pageId]) {
        if (status !== mapping.completeStatus) links[pageId].openStatus = status;
        Object.assign(links[pageId], { done: true, status: mapping.completeStatus });
        await saveLinks();
      }
      api.showSnack({ msg: 'Notion task marked completed!', type: 'SUCCESS' });
    } catch (e) {
      log(`Could not complete the page in Notion, the next sync tries again: ${e.message}`);
    } finally {
      hooksInFlight.delete(task.id);
    }
  }

  // --- API for the side panel. The token only ever goes in, never out. ---

  const uiActions = {
    getConfig: async () => ({
      config,
      hasToken: !!token,
      projects: (await api.getAllProjects()).map((p) => ({ id: p.id, title: p.title })),
    }),
    saveConfig: async (newConfig) => {
      config = cleanConfig(newConfig);
      storage.setItem(CONFIG_KEY, JSON.stringify(config));
      return { config };
    },
    setToken: async (newToken) => {
      const value = typeof newToken === 'string' ? newToken.trim() : '';
      if (value) await api.setSecret(TOKEN_SECRET_KEY, value);
      else await api.deleteSecret(TOKEN_SECRET_KEY);
      token = value || null;
      unresolvablePages.clear();
      return { hasToken: !!token };
    },
    listDatabases: async () => (token ? listDatabases() : []),
    syncNow: () => runSync({ isManual: true }),
    getLog: async () => logLines.join('\n'),
  };

  return { init, runSync, runSyncIfDue, onTaskComplete, uiActions };
}

// --- Messages from the side panel --------------------------------------------

/** True only for this plugin's own panel. Other windows must not read or change anything. */
function isOwnPanel(doc, source) {
  if (!source) return false;
  return Array.from(doc.querySelectorAll('iframe[data-plugin-iframe]')).some(
    (frame) => frame.getAttribute('data-plugin-id') === PLUGIN_ID && frame.contentWindow === source,
  );
}

function createMessageHandler(doc, uiActions, ready) {
  return async (event) => {
    const data = event.data;
    if (!data || data.type !== 'NOTION_SYNC_REQUEST' || !isOwnPanel(doc, event.source)) return;
    const response = { type: 'NOTION_SYNC_RESPONSE', id: data.id };
    try {
      if (!Object.prototype.hasOwnProperty.call(uiActions, data.action)) throw new Error('Unknown action');
      await ready;
      response.result = await uiActions[data.action](data.payload);
    } catch (e) {
      response.error = e.message;
    }
    // The desktop app runs on file://, which has no usable target origin.
    // The receiver was verified above and the response never contains the token.
    event.source.postMessage(response, '*');
  };
}

function startPlugin() {
  const sync = createNotionSync({
    api: PluginAPI,
    fetchFn: (url, options) => fetch(url, options),
    storage: localStorage,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  });
  const ready = sync.init();

  const onMessage = createMessageHandler(document, sync.uiActions, ready);
  window.addEventListener('message', onMessage);
  PluginAPI.onUnload(() => window.removeEventListener('message', onMessage));

  PluginAPI.registerHook(PluginAPI.Hooks.TASK_COMPLETE, async (payload) => {
    await ready;
    await sync.onTaskComplete(payload);
  });

  ready.then(
    () => setInterval(() => sync.runSyncIfDue(), 5000),
    (e) => console.error('Notion Sync could not start', e),
  );
}

if (typeof module !== 'undefined' && module.exports) {
  // Only for the tests in test/. Super Productivity does not define `module`.
  module.exports = {
    PLUGIN_ID, CONFIG_KEY, createMessageHandler, createNotionSync, toRichText,
  };
} else {
  startPlugin();
}
