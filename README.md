# Notion Two-Way Sync for Super Productivity

Syncs your [Notion](https://www.notion.so/) databases with [Super Productivity](https://super-productivity.com/) projects in both directions.

> Based on [punchkicker/SuperProductivity-Notion-sync](https://github.com/punchkicker/SuperProductivity-Notion-sync) v1.2.0 (GPL-3.0). Modified since December 2026, see [Changes](#changes-compared-to-the-original).

## Features
- **Multi-Database Mapping:** Connect multiple Notion databases to different Super Productivity projects simultaneously.
- **Custom Status Mapping:** Choose exactly which Notion statuses (e.g., "To Do", "In Progress", or even Blank) import into Super Productivity, and which status is applied when a task is completed.
- **Deep Content Sync:** Pull specific database properties (like "Summary") or the entire block-based Page Body into Super Productivity's Notes field using a built-in Markdown converter.
- **Offline Resolution:** Completions made while you were offline are sent to Notion with the next sync.
- **Push:** Optionally create Notion pages for new Super Productivity tasks.

## How the sync decides

The plugin remembers the state of both sides after each sync and only acts on what changed since then.

| What happened | Result |
|---|---|
| Task completed in SP | Page gets the Complete Status |
| Page gets the Complete Status | Task is completed in SP |
| Task or page is reopened | The other side is reopened too. In Notion, the page goes back to its last open status |
| Page gets any other status that is not imported | Nothing, the task stays open |
| Page gets the Delete Status | Open task is deleted in SP |
| Page is moved to the trash or no longer shared | Nothing, the task stays as it is |
| Imported task is deleted in SP | The page stays as it is and is not imported again while it keeps an import status |
| Task is finished as "won't do" | Nothing |

Titles and notes are only copied when a task or page is created. Later edits are not synced.

Use the plugin on one device only if your tasks are synced between devices. Two devices can otherwise import the same new page at the same time.

---

## 🚀 Installation & Setup

### 1. Build the Plugin File
Requires Super Productivity 20.3.2 or newer. Run `npm run build` in this repository to create `SuperProductivity-Notion-sync.zip`. *(Do not unzip it!)*

### 2. Install in Super Productivity
1. Open Super Productivity.
2. Click the **Settings** option at the bottom of the left side menu.
3. Select the **Plugins** tab in the top row.
4. Under "Install Plugin", click **Choose Plugin File** and select the `SuperProductivity-Notion-sync.zip` file.
5. You should now see a new **Notion Two-Way Sync** icon in the top right menu. Clicking this icon opens the side panel on the right side.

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
1. Open the **Notion Sync** side panel in Super Productivity.
2. Paste your Internal Integration Secret into the **Access Token** field and click **Save Credentials & Connect**. The plugin will securely fetch all databases you shared with it.
3. Click **Add Mapping** to link a Notion Database to a Super Productivity Project.
4. Set up your desired import statuses and complete status.
5. *(Optional)* Select a **Task Notes Mapping** to pull in a database description property, or pull in the full Notion Page Body. *(Note: Pulling the full page body adds a slight delay to respect Notion's API rate limits).*
6. Click **Save Mappings** and then **Sync Now** to pull in your tasks!

---

## 🛠️ Development

There are no dependencies. The tests need Node.js 20 or newer.

```bash
npm test        # unit tests with an in-memory Notion and Super Productivity
npm run build   # creates SuperProductivity-Notion-sync.zip
```

## Technical Architecture
- **`manifest.json`**: Declares plugin permissions and capabilities.
- **`plugin.js`**: Runs in the Super Productivity window. Owns the token, all Notion requests and the sync.
- **`index.html`**: The side panel. Sends requests to `plugin.js` with `postMessage` and never receives the token.

Where data is stored:
- **Token:** in Super Productivity's secret store. It is not encrypted, but it is never synced or exported, and it is deleted when you uninstall the plugin.
- **Links between pages and tasks:** in the plugin's synced data. If they are lost, they are rebuilt from the "Open in Notion" link in the task notes.
- **Mappings:** in the local storage of the device.

## Changes compared to the original

**1.3.0 (December 2026)**
- Tasks are only completed if the Notion page really has the Complete Status.
- Several mappings on one database no longer complete each other's tasks.
- Page links are stored separately instead of as invisible characters in the title. Titles with `#tags` no longer create duplicates.
- Reopening works in both directions, and tasks deleted in SP are not imported again.
- Push only covers tasks created after it was enabled, unless you choose otherwise. Subtasks are skipped and long notes are no longer cut off at 2,000 characters.
- The token is kept in the secret store, and only the plugin's own panel can talk to the background script.
- Names from Notion are never inserted as HTML.
- Removed the unused `corsproxy.io` host.
- Requests respect Notion's rate limit, are retried when needed and show Notion's error message.
