// =========================================================================
// NOTION TWO-WAY SYNC - background part
//
// Runs inside the Super Productivity window. Owns the Notion token, all
// Notion requests and the sync. The side panel (index.html) only talks to it
// through PluginAPI.onMessage, see createMessageHandler.
// =========================================================================

const CONFIG_KEY = 'notion_two_way_sync_config';
const LEGACY_CONFIG_KEY = 'notion_sync_config'; // the original plugin (v1.2.0) kept its token in here
const TOKEN_SECRET_KEY = 'notionToken';
const LINKS_DATA_KEY = 'links';

const NOTION_API = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';
const REQUEST_GAP_MS = 350; // Notion allows 180 requests per minute on most plans
const REQUEST_TIMEOUT_MS = 30000;
const MAX_RETRIES = 4; // waits 2, 4, 8 and 16 seconds
const MAX_TEXT_LENGTH = 2000; // Notion limit per rich text item
const MAX_RICH_TEXT_ITEMS = 100; // Notion limit per rich text array
const MAX_PAGES_PER_LIST = 50;
const MAX_BACKGROUND_CHECKS = 20; // per database and sync
const UNAVAILABLE_CHECK_MS = 60 * 60 * 1000; // pages in the trash or no longer shared
const LOST_PUSH_MARGIN_MS = 10 * 60 * 1000; // Notion rounds created_time to the minute, and clocks differ
const MAX_LOG_LINES = 300;

const EMPTY_STATUS = '__EMPTY__';
const PAGE_BODY = '__PAGE_BODY__';
const OFFLINE = 'Notion is not reachable';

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

const isTrashed = (page) => !!(page.archived || page.in_trash);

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

/** Only pages assigned to the mapping's person, if the mapping filters by assignee. */
function importFilter(mapping) {
  if (!mapping.assigneeProperty) return statusFilter(mapping);
  return {
    and: [statusFilter(mapping), { property: mapping.assigneeProperty, people: { contains: mapping.assigneeId } }],
  };
}

function isAssignedTo(page, mapping) {
  if (!mapping.assigneeProperty) return true;
  const prop = (page.properties || {})[mapping.assigneeProperty];
  const people = (prop && prop.type === 'people' && prop.people) || [];
  return people.some((user) => normalizeId(user.id) === normalizeId(mapping.assigneeId));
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
  const strings = (key) => (Array.isArray(raw[key]) ? raw[key].filter((s) => typeof s === 'string') : []);
  return {
    notionDbId: str('notionDbId'),
    spProjectId: str('spProjectId'),
    statusProperty: str('statusProperty'),
    statusPropertyType: str('statusPropertyType'),
    importStatuses: strings('importStatuses'),
    completeStatus: str('completeStatus'),
    doneStatuses: strings('doneStatuses'),
    deleteStatus: str('deleteStatus'),
    notesMapping: str('notesMapping'),
    assigneeProperty: str('assigneeProperty'),
    assigneeId: str('assigneeId'),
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
  if (mapping.assigneeProperty && !mapping.assigneeId) return 'no person selected for the assignee filter';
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
 *
 * link.status is undefined if the link was restored from the task notes. Repeated,
 * duplicated and restored tasks copy these notes, so a completed or deleted page
 * may belong to an older task: then the open task is left alone.
 */
/** The complete status and the other statuses that count as done, e.g. a review after the work. */
function isDoneStatus(mapping, status) {
  return !!status && (status === mapping.completeStatus || mapping.doneStatuses.includes(status));
}

/** Pages with these statuses are never imported, even if they are import statuses too. */
function isFinalStatus(mapping, status) {
  return isDoneStatus(mapping, status) || (!!mapping.deleteStatus && status === mapping.deleteStatus);
}

function decideAction({ taskDone, status, link, isActive, mapping }) {
  const isKnown = link.status !== undefined;
  const pageChanged = isKnown && status !== link.status;

  if (mapping.deleteStatus && status === mapping.deleteStatus) {
    // Never delete a task that the user completed or reopened in the meantime.
    return pageChanged && !taskDone && !link.done ? 'deleteInSp' : 'none';
  }
  // A page that is done already keeps its status, so completing never moves a ticket backwards.
  const isComplete = isDoneStatus(mapping, status);
  if (taskDone && !isComplete) {
    if (!link.done) return mapping.completeStatus ? 'completeInNotion' : 'none';
    return isActive && pageChanged ? 'reopenInSp' : 'none';
  }
  if (!taskDone && isComplete && isKnown) {
    return link.done && !pageChanged ? 'reopenInNotion' : 'completeInSp';
  }
  return 'none';
}

// --- Sync engine -----------------------------------------------------------

function createNotionSync({ api, storage, sleep, now }) {
  let config = cleanConfig({});
  let token = null;
  // pageId -> { taskId, dbId, status, done, openStatus, gone, unavailable, otherAssignee }
  // status/done: both sides after the last sync. openStatus: where to go back to when reopened.
  // gone: project of a task deleted in SP. unavailable: page in the trash or no longer shared.
  // otherAssignee: page no longer assigned to the person that the mapping filters by.
  let links = {};
  let savedLinks = '{}';
  let hasUnsavedLinks = false;
  let lastReportedProblem = '';
  let currentRun = null;
  let rerunRequested = false;
  let lastSyncAt = 0;
  let nextRequestAt = 0;
  const logLines = [];
  const lastCheckedAt = new Map(); // pageId -> time, for pages outside the import statuses
  const unresolvablePages = new Set();
  const lostPushes = new Map(); // taskId -> push without an answer, the page may exist anyway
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
    await moveLegacyToken();
    await loadLinks();
  }

  /** The original plugin kept the token in plain text in local storage, where every plugin can read it. */
  async function moveLegacyToken() {
    let legacy = null;
    try {
      legacy = JSON.parse(storage.getItem(LEGACY_CONFIG_KEY));
    } catch (e) {
      return;
    }
    if (!legacy || typeof legacy !== 'object' || !('notionToken' in legacy)) return;
    const legacyToken = typeof legacy.notionToken === 'string' ? legacy.notionToken.trim() : '';
    try {
      if (!token && legacyToken) {
        await api.setSecret(TOKEN_SECRET_KEY, legacyToken);
        token = legacyToken;
      }
      delete legacy.notionToken;
      storage.setItem(LEGACY_CONFIG_KEY, JSON.stringify(legacy));
      log('Removed the token of the original Notion Sync plugin from local storage');
    } catch (e) {
      log(`Could not remove the token of the original plugin from local storage: ${e.message}`);
    }
  }

  async function loadLinks() {
    if (hasUnsavedLinks) return; // saving failed before, so the stored links are outdated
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
    hasUnsavedLinks = true;
    await api.persistDataSynced(json, LINKS_DATA_KEY);
    savedLinks = json;
    hasUnsavedLinks = false;
  }

  // --- Notion requests ---

  async function waitForRequestSlot() {
    const slot = Math.max(now(), nextRequestAt);
    nextRequestAt = slot + REQUEST_GAP_MS;
    const wait = slot - now();
    if (wait > 0) await sleep(wait);
  }

  /** PluginAPI.request only reaches the hosts in the manifest, so the token cannot go anywhere else. */
  async function notion(method, endpoint, body) {
    for (let attempt = 0; ; attempt++) {
      await waitForRequestSlot();
      try {
        return await api.request(NOTION_API + endpoint, {
          method,
          headers: { Authorization: `Bearer ${token}`, 'Notion-Version': NOTION_VERSION },
          body,
          timeout: REQUEST_TIMEOUT_MS,
        });
      } catch (e) {
        const body = (e.error && typeof e.error === 'object' && e.error) || {};
        const isBlocked = body.code === 'public_api_request_blocked';
        const canRetry = (e.status === 429 && !isBlocked) || e.status === 529 || (method === 'GET' && e.status >= 500);
        if (!canRetry || attempt >= MAX_RETRIES) {
          if (!e.status) log(`Request failed: ${e.message}`);
          const error = new Error(e.status ? `Notion ${e.status}: ${body.message || 'request failed'}` : OFFLINE);
          error.status = e.status;
          throw error;
        }
        // The app does not pass on the Retry-After header, but Notion repeats it in the body.
        const retryAfter = Number((body.additional_data || {}).retry_after);
        const seconds = retryAfter > 0 ? Math.min(retryAfter, 60) : 2 ** (attempt + 1);
        log(`Notion answered ${e.status}, retrying in ${seconds}s`);
        await sleep(seconds * 1000);
      }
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

  function queryPages(dbId, filter) {
    return fetchAllPages((cursor) =>
      notion('POST', `/databases/${dbId}/query`, { filter, page_size: 100, start_cursor: cursor }),
    );
  }

  const getPage = (pageId) => notion('GET', `/pages/${pageId}`);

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

  /** Needs the capability "Read user information without email addresses", otherwise Notion answers 403. */
  async function listUsers() {
    const users = await fetchAllPages((cursor) =>
      notion('GET', `/users?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`),
    );
    return users
      .filter((user) => user.type === 'person')
      .map((user) => ({ id: user.id, name: user.name || user.id }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // --- Sync steps ---

  function linksOf(dbId) {
    return Object.entries(links).filter(([, link]) => link.dbId === dbId);
  }

  function groupByDatabase(report) {
    const groups = new Map();
    const pairs = new Map(); // two mappings for the same pair would compete for the same tasks
    config.mappings.forEach((mapping, i) => {
      const pair = `${mapping.notionDbId} ${mapping.spProjectId}`;
      const problem =
        mappingProblem(mapping) || (pairs.has(pair) && `same database and project as mapping ${pairs.get(pair)}`);
      if (problem) {
        report.problems.add(`Mapping ${i + 1} skipped: ${problem}`);
        return;
      }
      pairs.set(pair, i + 1);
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
      const link = links[pageId];
      if (link && (!link.gone || taskIds.has(link.taskId))) continue; // the page belongs to another task

      let dbId = null;
      try {
        const page = await getPage(pageId);
        dbId = page.parent && page.parent.database_id;
      } catch (e) {
        log(`Could not look up a linked page: ${e.message}`);
        if (e.status !== 404) continue;
      }
      if (dbId) links[pageId] = { taskId: task.id, dbId: normalizeId(dbId) };
      else unresolvablePages.add(pageId);
    }
  }

  /** A task can be completed and archived before a sync saw it, e.g. offline or on another device. */
  async function completeArchivedTask(mappings, pageId, link, task, hit, report) {
    const mapping = mappingForTask(mappings, task);
    if (!mapping.completeStatus) return false;
    const page = hit ? hit.page : await getPage(pageId);
    const status = readStatus(page, mapping.statusProperty);
    if (!isTrashed(page) && status !== undefined && !isFinalStatus(mapping, status)) {
      await writeStatus(page, mapping, mapping.completeStatus);
      report.updatedInNotion++;
    }
    Object.assign(link, { done: true, status: isDoneStatus(mapping, status) ? status : mapping.completeStatus });
    return true;
  }

  async function handleMissingTask(mappings, pageId, link, active, report) {
    const hit = active.get(pageId);
    if (link.gone) {
      // Import it again once the page left the import statuses or the database got another project.
      if (!hit || link.gone !== hit.mapping.spProjectId) delete links[pageId];
      return;
    }
    if (link.done) {
      if (!hit) {
        delete links[pageId];
        return;
      }
      // Right after a change, the query can still return the old status.
      const status = readStatus(await getPage(pageId), hit.mapping.statusProperty);
      if (status === link.status) active.delete(pageId);
      else delete links[pageId]; // reopened in Notion after the task was archived: import again
      return;
    }
    const archive = await report.getArchivedTasks();
    if (!archive.size) return; // SP returns an empty list if it cannot load the archive: decide later
    const task = archive.get(link.taskId);
    if (task && task.isDone && !isWontDo(task) && (await completeArchivedTask(mappings, pageId, link, task, hit, report))) {
      active.delete(pageId);
      if (!hit) delete links[pageId];
    } else if (hit) {
      link.gone = hit.mapping.spProjectId; // deleted in SP: do not import it again
    } else {
      delete links[pageId];
    }
  }

  /** Linked tasks that are no longer in the task list: archived or deleted in SP. */
  async function handleMissingTasks(dbId, mappings, active, tasksById, report) {
    if (!tasksById.size) return; // SP may not have loaded its tasks yet
    for (const [pageId, link] of linksOf(dbId)) {
      if (tasksById.has(link.taskId)) {
        delete link.gone;
        continue;
      }
      try {
        await handleMissingTask(mappings, pageId, link, active, report);
      } catch (e) {
        if (e.status === 404) delete links[pageId];
        else report.problems.add(`Update failed: ${e.message}`);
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

  async function importPages(dbId, active, tasks, report) {
    const linkedTasks = new Set(Object.values(links).map((l) => l.taskId));
    const taskByPage = new Map();
    for (const task of tasks) {
      const pageId = !linkedTasks.has(task.id) && pageIdFromNotes(task.notes);
      if (pageId && !taskByPage.has(pageId)) taskByPage.set(pageId, task.id);
    }
    for (const [pageId, { page, mapping }] of active) {
      if (links[pageId]) continue;
      if (taskByPage.has(pageId)) {
        // restoreLinks could not look the page up, e.g. while Notion was not reachable.
        links[pageId] = { taskId: taskByPage.get(pageId), dbId };
        continue;
      }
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
    const isImportStatus = (status) => mappings.some((m) => m.importStatuses.includes(status));
    for (const [pageId, link] of linksOf(dbId)) {
      const task = tasksById.get(link.taskId);
      if (!task || isWontDo(task) || active.has(pageId) || (task.isDone && link.done)) continue;
      if (link.unavailable && now() - (lastCheckedAt.get(pageId) || 0) < UNAVAILABLE_CHECK_MS) continue;
      const isSettled =
        link.unavailable ||
        link.otherAssignee ||
        (link.status === undefined
          ? lastCheckedAt.has(pageId) // restored link that was left alone
          : !link.done && !task.isDone && !isImportStatus(link.status));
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

  async function reconcile(mappings, pageId, page, task, report, isFresh) {
    const link = links[pageId];
    const mapping = mappingForTask(mappings, task);
    if (isTrashed(page)) {
      link.unavailable = true; // keep the task, the user decides what happens to it
      return;
    }
    delete link.unavailable;
    // Assigned to someone else since: checked in the background like pages outside the import statuses.
    if (isAssignedTo(page, mapping)) delete link.otherAssignee;
    else link.otherAssignee = true;
    const status = readStatus(page, mapping.statusProperty);
    if (status === undefined) {
      report.problems.add(`Status property "${mapping.statusProperty}" not found in Notion`);
      return;
    }
    const { completeStatus } = mapping;
    const isFinal = isFinalStatus(mapping, status);
    const isActive = !isFinal && mappings.some((m) => m.importStatuses.includes(status));
    if (touchedTasks.has(task.id)) return;

    const action = decideAction({ taskDone: !!task.isDone, status, link, isActive, mapping });
    if (action === 'reopenInSp' && !isFresh) {
      // Right after the user completed the task, the query can still return the old status.
      await reconcile(mappings, pageId, await getPage(pageId), task, report, true);
      return;
    }
    if (!isFinal) link.openStatus = status;

    if (action === 'completeInNotion') {
      await writeStatus(page, mapping, completeStatus);
      Object.assign(link, { done: true, status: completeStatus });
      report.updatedInNotion++;
    } else if (action === 'reopenInNotion') {
      // The mapping may have changed since, so never go back to a done or the delete status.
      const target = [link.openStatus, ...mapping.importStatuses].find((s) => s && !isFinalStatus(mapping, s));
      if (!target) return;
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
    } else if (link.status !== undefined || !isFinal || task.isDone) {
      // A restored link to a completed or deleted page stays unknown, see decideAction.
      Object.assign(link, { done: !!task.isDone, status });
    }
  }

  async function reconcileTasks(dbId, mappings, active, tasksById, report) {
    const run = async (pageId, page) => {
      const link = links[pageId];
      const task = link && tasksById.get(link.taskId);
      if (!task || isWontDo(task)) return;
      try {
        await reconcile(mappings, pageId, page || (await getPage(pageId)), task, report, !page);
      } catch (e) {
        if (e.status === 404 && links[pageId]) links[pageId].unavailable = true;
        else report.problems.add(`Update failed: ${e.message}`);
      }
    };

    const toCheck = selectPagesToCheck(dbId, mappings, active, tasksById);
    for (const [pageId, { page }] of active) await run(pageId, page);
    for (const pageId of toCheck) {
      lastCheckedAt.set(pageId, now());
      await run(pageId);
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

  async function linkPushedTask(taskId, page, dbId, status, report) {
    links[normalizeId(page.id)] = { taskId, dbId, status, openStatus: status, done: false };
    report.pushed++;
    // Read again, because the user may have changed the notes while the page was created.
    const task = (await api.getTasks()).find((t) => t.id === taskId);
    if (task) {
      const link = notionLink(page);
      await api.updateTask(taskId, { notes: task.notes ? `${task.notes}\n\n---\n\n${link}` : link });
    }
    // Saved right away, so a later error cannot create the page twice.
    await saveLinks().catch((e) => report.problems.add(`Links not saved: ${e.message}`));
  }

  /** Without an answer to a push, the page may exist anyway: link it instead of creating it twice. */
  async function findLostPushes(dbId, report) {
    const pushes = [...lostPushes].filter(([, push]) => push.dbId === dbId);
    if (!pushes.length) return;
    const since = new Date(Math.min(...pushes.map(([, push]) => push.at)) - LOST_PUSH_MARGIN_MS).toISOString();
    const pages = await queryPages(dbId, { timestamp: 'created_time', created_time: { on_or_after: since } });
    for (const [taskId, { title, status }] of pushes) {
      lostPushes.delete(taskId);
      const page = pages.find((p) => !links[normalizeId(p.id)] && pageTitle(p) === title);
      if (page) await linkPushedTask(taskId, page, dbId, status, report);
    }
  }

  async function pushNewTasks(dbId, mapping, report) {
    if (!mapping.pushNewTasks || !mapping.defaultPushStatus) return;
    if (isFinalStatus(mapping, mapping.defaultPushStatus)) {
      report.problems.add('Push skipped: the default status is also a done or the delete status');
      return;
    }
    const candidates = selectTasksToPush(mapping, await api.getTasks());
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
    // Assigned to the filtered person, so the new page is imported like the others.
    const { assigneeProperty } = mapping;
    if (assigneeProperty && (properties[assigneeProperty] || {}).type !== 'people') {
      report.problems.add(`Push skipped: "${assigneeProperty}" is not a person property`);
      return;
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
        if (assigneeProperty) body.properties[assigneeProperty] = { people: [{ id: mapping.assigneeId }] };
        if (task.notes && canPushNotes) {
          const richText = toRichText(task.notes);
          if (notesTarget === PAGE_BODY) {
            body.children = [{ object: 'block', type: 'paragraph', paragraph: { rich_text: richText } }];
          } else {
            body.properties[notesTarget] = { rich_text: richText };
          }
        }
        const status = mapping.defaultPushStatus;
        const page = await notion('POST', '/pages', body).catch((e) => {
          if (!e.status || e.status >= 500) {
            lostPushes.set(task.id, { dbId, title: task.title.trim() || 'Untitled', status, at: now() });
          }
          throw e;
        });
        await linkPushedTask(task.id, page, dbId, status, report);
      } catch (e) {
        report.problems.add(`Push failed: ${e.message}`);
      }
    }
  }

  async function syncDatabase(dbId, mappings, tasks, report) {
    const active = new Map();
    for (const mapping of mappings) {
      for (const page of await queryPages(dbId, importFilter(mapping))) {
        const status = readStatus(page, mapping.statusProperty);
        if (!isFinalStatus(mapping, status) && !active.has(page.id)) active.set(page.id, { page, mapping });
      }
    }
    const tasksById = new Map(tasks.map((t) => [t.id, t]));
    await handleMissingTasks(dbId, mappings, active, tasksById, report);
    await findLostPushes(dbId, report); // before the import, the page may have an import status
    await importPages(dbId, active, tasks, report);
    await reconcileTasks(dbId, mappings, active, tasksById, report);
    for (const mapping of mappings) await pushNewTasks(dbId, mapping, report);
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

  /** Automatic syncs run unnoticed, so show a new problem once. Being offline is normal. */
  function notifyAboutProblems(problems) {
    const text = problems.filter((p) => p !== OFFLINE).slice(0, 2).join(' | ');
    if (text && text !== lastReportedProblem) api.showSnack({ msg: `Notion sync: ${text}`, type: 'ERROR' });
    lastReportedProblem = text;
  }

  async function syncOnce(isManual) {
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
        }
        await saveLinks().catch((e) => report.problems.add(`Links not saved: ${e.message}`));
      }
    }
    const summary =
      `${report.imported} imported, ${report.updatedInSp} updated and ${report.deletedInSp} deleted in SP, ` +
      `${report.updatedInNotion} updated and ${report.pushed} created in Notion`;
    const problems = Array.from(report.problems);
    problems.forEach((p) => log(`Problem: ${p}`));
    if (!isManual) notifyAboutProblems(problems);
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
      let isManualRun = isManual;
      do {
        rerunRequested = false;
        lastSyncAt = now();
        try {
          message = `Sync finished: ${await syncOnce(isManualRun)}`;
        } catch (e) {
          message = `Sync failed: ${e.message}`;
        }
        log(message);
        isManualRun = rerunRequested;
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
    if (!entry || entry[1].done) return;
    const [pageId, { dbId }] = entry;
    const mappings = config.mappings.filter((m) => m.notionDbId === dbId && !mappingProblem(m));
    if (!mappings.length) return;
    const mapping = mappingForTask(mappings, task);
    if (!mapping.completeStatus) return;

    touchedTasks.add(task.id);
    hooksInFlight.add(task.id);
    try {
      const page = await getPage(pageId);
      const status = readStatus(page, mapping.statusProperty);
      if (status === undefined || isTrashed(page)) return; // reported by the next sync
      const isDone = isDoneStatus(mapping, status);
      if (!isDone) await writeStatus(page, mapping, mapping.completeStatus);
      if (links[pageId]) {
        if (!isFinalStatus(mapping, status)) links[pageId].openStatus = status;
        Object.assign(links[pageId], { done: true, status: isDone ? status : mapping.completeStatus });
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
    // Only the frequency, so it can never undo mappings that the panel saves at the same time.
    saveFrequency: async (minutes) => {
      config = cleanConfig({ ...config, syncFrequency: minutes });
      storage.setItem(CONFIG_KEY, JSON.stringify(config));
      return { syncFrequency: config.syncFrequency };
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
    listUsers: async () => (token ? listUsers() : []),
    syncNow: () => runSync({ isManual: true }),
    getLog: async () => logLines.join('\n'),
  };

  return { init, runSync, runSyncIfDue, onTaskComplete, uiActions };
}

// --- Start -----------------------------------------------------------------

/** Super Productivity only forwards messages from this plugin's own panel. */
function createMessageHandler(uiActions, ready) {
  return async (message) => {
    const { action, payload } = message || {};
    if (!Object.prototype.hasOwnProperty.call(uiActions, action)) throw new Error('Unknown action');
    await ready;
    return uiActions[action](payload);
  };
}

function startPlugin() {
  const sync = createNotionSync({
    api: PluginAPI,
    storage: localStorage,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  });
  // Super Productivity shows an error for the plugin if this fails.
  const ready = new Promise((resolve) => {
    PluginAPI.onReady(async () => {
      const start = sync.init();
      resolve(start);
      await start;
      setInterval(() => sync.runSyncIfDue(), 5000); // stopped by the app when the plugin is disabled
    });
  });

  PluginAPI.onMessage(createMessageHandler(sync.uiActions, ready));
  PluginAPI.registerHook(PluginAPI.Hooks.TASK_COMPLETE, async (payload) => {
    await ready;
    await sync.onTaskComplete(payload);
  });
}

if (typeof module !== 'undefined' && module.exports) {
  // Only for the tests in test/. Super Productivity does not define `module`.
  module.exports = { CONFIG_KEY, createMessageHandler, createNotionSync, toRichText };
} else {
  startPlugin();
}
