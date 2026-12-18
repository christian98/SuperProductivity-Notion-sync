# Notion Two-Way Sync for Super Productivity

Syncs your [Notion](https://www.notion.so/) databases with [Super Productivity](https://super-productivity.com/) projects in both directions.

> Based on [punchkicker/SuperProductivity-Notion-sync](https://github.com/punchkicker/SuperProductivity-Notion-sync) v1.2.0 (GPL-3.0). Modified since December 2026, see [Changes](#changes-compared-to-the-original).

## Features
- **Multi-Database Mapping:** Connect multiple Notion databases to different Super Productivity projects simultaneously.
- **Custom Status Mapping:** Choose exactly which Notion statuses (e.g., "To Do", "In Progress", or even Blank) import into Super Productivity, and which status is applied when a task is completed. Further statuses, like a review after your work, can complete the task too.
- **Deep Content Sync:** Pull specific database properties (like "Summary") or the entire block-based Page Body into Super Productivity's Notes field using a built-in Markdown converter.
- **Offline Resolution:** Completions made while you were offline are sent to Notion with the next sync.
- **Push:** Optionally create Notion pages for new Super Productivity tasks.
- **Assignee Filter:** Optionally import only pages assigned to one person, for example your own tickets from a team's database.

## How the sync decides

The plugin remembers the state of both sides after each sync and only acts on what changed since then.

| What happened | Result |
|---|---|
| Task completed in SP | Page gets the Complete Status, unless it has one of the other done statuses already |
| Page gets the Complete Status or one of the other done statuses | Task is completed in SP |
| Page moves on from one done status to another, e.g. from review to released | Nothing, the task stays completed |
| Task or page is reopened | The other side is reopened too. In Notion, the page goes back to its last open status |
| Page gets any other status that is not imported | Nothing, the task stays open |
| Page gets the Delete Status | Open task is deleted in SP, unless it was completed or reopened since |
| Page is moved to the trash or no longer shared | Nothing, the task stays as it is. The page is checked again once an hour |
| Task is completed and archived before a sync | Page gets the Complete Status, unless it has a done or the Delete Status already |
| Imported task is deleted in SP | The page stays as it is and is not imported again while it keeps an import status |
| Task is finished as "won't do" | Nothing |
| Page is assigned to someone else (assignee filter) | Nothing, the task stays as it is. Completing it still completes the page, so delete the task if the page is no longer yours |
| A copy of a task keeps the "Open in Notion" link (repeated, duplicated or restored from the archive) | If the page is completed, nothing changes. The copy follows the page once one of them changes |

Titles and notes are only copied when a task or page is created. Later edits are not synced.

## Known limits

- Use the plugin on one device only if your tasks are synced between devices. Two devices can otherwise import the same new page at the same time.
- Each Notion database and Super Productivity project can be connected by one mapping only. Select all statuses to import in that mapping.
- Tasks that you move into a mapped project later are not pushed, unless you also push existing tasks.
- A task that you deleted comes back only after its page has left the import statuses and entered them again. Removing a status from a mapping and adding it back counts as leaving, and so does connecting the database to another project.
- If the answer to a new page gets lost, the next sync looks for a page with the same title created since then and links it. This works only while the app keeps running.
- Pages outside the import statuses need one request each, so up to 20 of them are checked per database and sync.
- About 1,400 links fit into the plugin's synced data (256 KB). Beyond that, the sync shows "Links not saved" and keeps the links until the app is closed.
- Databases with several data sources are not supported, because the plugin uses the Notion API version 2022-06-28.
- Turning on the assignee filter does not remove tasks that were imported before it.

---

## 🚀 Installation & Setup

### 1. Download the Plugin
Requires Super Productivity 20.0.0 or newer. Download `notion-two-way-sync.zip` from the [latest release](https://github.com/christian98/SuperProductivity-Notion-sync/releases/latest). *(Do not unzip it!)*

### 2. Install in Super Productivity
1. Open **Settings** → **Plugins** → **Community**.
2. Click **Install from file** and select `notion-two-way-sync.zip`.
3. Turn the plugin on.
4. A new **Notion Two-Way Sync** icon (two arrows) appears at the top right. Clicking it opens the side panel.

### 3. Generate a Notion Integration Token
Notion requires a secret token so the plugin can securely read your databases.
1. Log into your Notion account and navigate to the [My Integrations](https://www.notion.so/my-integrations) dashboard.
2. Click **New connection**.
3. Name it "Super Productivity Sync" and select the workspace you want to sync.
4. Click **Submit** / **Create connection**.
5. Copy the generated **Internal Integration Secret**.

### 4. Give the Connection Access to your Databases
**Important:** The integration token can only see databases you explicitly share with it!
1. Open the Notion page containing the database you want to sync.
2. Click the three dots `...` in the top right corner of the page.
3. Scroll down to **Add connections** (or "Connect to").
4. Search for "Super Productivity Sync" and select it.
5. Click **Confirm**.

### 5. Connect and Map in the Plugin
1. Open the **Notion Two-Way Sync** side panel in Super Productivity.
2. Paste your Internal Integration Secret into **Access token** and click **Save and connect**. The plugin loads all databases you shared with the connection.
3. Click **Add mapping** and choose a Notion database, a Super Productivity project and the status property.
4. Choose the statuses to import and the status for completed tasks. *(Optional)* Under **Other statuses that complete the task**, select the statuses that follow your work, e.g. "PM Review", "Ready for Release" and "Done". Each of them completes the task, and completing a task never changes them.
5. *(Optional)* Copy a property or the page content into the task notes. The page content needs an extra request per task, so the first sync takes longer.
6. *(Optional)* To import only the pages of one person, choose a person property under **Only import pages assigned to a person in** and select the person. The list of people needs the capability **Read user information without email addresses**, which you can turn on in the connection's settings in Notion. Pages that push creates for this mapping are assigned to that person.
7. Click **Save mappings** and then **Sync now**.

---

## 🛠️ Development

There are no dependencies. The tests need Node.js 20 or newer.

```bash
npm test        # unit tests with an in-memory Notion and Super Productivity
npm run build   # creates notion-two-way-sync.zip
```

To publish a release, set the new `version` in `manifest.json`, commit it and push a tag with the same version:

```bash
git tag v1.4.0
git push origin v1.4.0
```

The [release workflow](.github/workflows/release.yml) then runs the tests, builds the plugin file and publishes it with its SHA-256.

## Technical Architecture
- **`manifest.json`**: Declares permissions, the only allowed host and which data goes to Notion.
- **`plugin.js`**: Runs in the Super Productivity window. Owns the token, all Notion requests and the sync.
- **`index.html`**: The side panel. Sends requests to `plugin.js` (`PluginAPI.onMessage`) and never receives the token.

Where data is stored:
- **Token:** in Super Productivity's secret store. It is not encrypted, but it is never synced or exported, and it is deleted when you uninstall the plugin. The original Notion Sync plugin kept its token in plain text in local storage: on start, this plugin removes it from there and uses it if no token is saved yet. Uninstall the original plugin, because it stops syncing without its token.
- **Links between pages and tasks:** in the plugin's synced data. If they are lost, they are rebuilt from the "Open in Notion" link in the task notes.
- **Mappings:** in the local storage of the device.

## Changes compared to the original

**1.4.0 (December 2026)**
- Optional assignee filter: a mapping can import only pages assigned to one person. Pages it pushes are assigned to that person.
- Other done statuses: besides the complete status, further statuses can complete the task. Completing a task in SP leaves a page in such a status as it is.

**1.3.1 (December 2026)**
- The token of the original plugin is removed from local storage and moved into the secret store.
- Changing the sync frequency no longer undoes mappings saved right after it.

**1.3.0 (December 2026)**
- Tasks are only completed if the Notion page really has the Complete Status.
- Several mappings on one database no longer complete each other's tasks.
- Page links are stored separately instead of as invisible characters in the title. Titles with `#tags` no longer create duplicates.
- Reopening works in both directions, and tasks deleted in SP are not imported again.
- Copies of a task, failed lookups and lost answers from Notion no longer complete tasks or create duplicates.
- Completions of archived tasks reach Notion, even if the archive could not be loaded at first.
- Push only covers tasks created after it was enabled, unless you choose otherwise. Subtasks are skipped and long notes are no longer cut off at 2,000 characters.
- The token is kept in the secret store, and only the plugin's own panel can talk to the background script.
- Requests go through `PluginAPI.request`, so the app itself blocks every host except `api.notion.com`.
- Names from Notion are never inserted as HTML.
- Removed the unused `corsproxy.io` host.
- Requests respect Notion's rate limit and its requested wait, and are retried when needed. New problems of the automatic sync are shown once.
- The panel uses the app's own design, including dark mode.
