<p align="center">
  <img src="docs/images/banner.png" alt="Email Sub Manager - organize email records into tagged sub lists" width="100%">
</p>

<h1 align="center">Email Sub Manager</h1>

<p align="center">
  A desktop app for organizing email records into tagged sub lists, planning your day with a drag-and-drop workflow, and keeping a clear history of every change.
</p>

<p align="center">
  <a href="https://github.com/MohammedEZ-zaary/SubEmailManager/releases/latest"><b>Download the latest release</b></a>
</p>

---

## What it does

Email Sub Manager keeps your email records in **sub lists**, grouped by **tag**. Each record stores the email, password, proxy, proxy port, backup (recovery) email, authentication code and backup code. Everything is saved automatically to simple JSON files that sit next to the app, so your data is always yours and easy to back up.

## Features

**Sub lists and records**
- Group sub lists by tag, search across lists, and filter records inside a list.
- View records as a table, raw text, or detailed cards with a full **change history** per record.
- **Hover an email** in the table to see all of its details (secrets stay masked until you press *Show secrets*).
- **Filter by what changed:** show records whose password, proxy, proxy port, backup email, authentication code or backup code was changed, or that never changed.
- **Select several records** (checkboxes, shift-click for a range) and edit a field, move them to another sub list, or send them to Bad Records in one step.
- **Star a sub list** in the sidebar to mark it active, and show only active lists with one click.
- Import from Excel (tab-separated) or semicolon-separated text, and export a list to an Excel `.xlsx` file.
- Copy a list as **Excel format** or **raw text** (`email;password;proxy;proxy_port;backup_email;auth_code`, no header line; empty values are skipped).
- **Export only what you need:** Copy and Download use the records you selected, or the records that pass the current filters, instead of the whole list.
- Bulk tools: update one field for many records, assign proxy IPs in order, and remove a pasted list of emails.
- **Move an email to another sub list.** Moving inside the same tag is instant; moving to a different tag shows a warning first.

**Bad Records**
- Deleted records are not lost: they move to **Bad Records** and can be restored to Main at any time.
- Paste a list of emails (`email`, `email;password`, or full rows) to move all matching records to Bad Records in one step.

**WorkFlow**
- Create named, dated **workflow drafts** and reopen them any day.
- Drag sub lists from their tags into three columns: **Pre Action Queue**, **Working On** and **Done Action**.
- In *Working On*, write notes, tick the actions you did, and save **today's actions**. Every saved day stays in the draft.

**Insights**
- Totals for lists, records, available actions and bad records.
- A **Good vs Bad records** chart (daily change or running totals, curve or straight lines, 7 / 30 / 90 days or all time).

**Action library**
- Reusable actions for Day one, Day two and Day three, plus your own **custom action lists**.

**Portable and self-updating**
- Ships as a single portable `.exe`. Your `data` folder lives next to it.
- Checks GitHub for a newer release and updates itself with one click.
- Light and dark mode with a custom accent color.

## Screenshots

> The screenshots use made-up demo data.

**Sub lists and records**

![Main list view](docs/images/main-list.png)

**WorkFlow board**

![WorkFlow board](docs/images/workflow.png)

**Insights**

![Insights chart](docs/images/insights.png)

## Getting started

### Use the portable app (Windows)

1. Download `EmailSubManager-portable.exe` from the [latest release](https://github.com/MohammedEZ-zaary/SubEmailManager/releases/latest).
2. Put it in a folder you can write to, such as Documents or the Desktop (not *Program Files*).
3. Run it. A `data` folder is created next to the `.exe` on the first save.

To bring existing data along, copy your `data` folder next to the `.exe`.

### Run from source

Requires [Node.js](https://nodejs.org/).

```bash
git clone https://github.com/MohammedEZ-zaary/SubEmailManager.git
cd SubEmailManager
npm install
npm start
```

## Your data

| File | What it holds |
| --- | --- |
| `data/data.json` | Your sub lists, records, action library and workflow drafts |
| `data/badRecords.json` | Records moved to Bad Records |
| `data/update-config.json` | The GitHub repository used for update checks |

- When running the portable `.exe`, the `data` folder is next to the `.exe`.
- When running from source, it is the project's `data` folder.
- Updates never touch the `data` folder. For a backup, copy the folder or use **Export** in the app.

## Import format

Records can be imported as semicolon-separated text or pasted from Excel. A header row is optional.

```
email;password;proxy;proxy_port;backup_email;authentication_code;backup_code
```

Only the email and password are required.

## Updating

Open **Settings -> App updates** and press **Check for updates**. If a newer release exists, press **Update now**. The app downloads the new `.exe` from the GitHub release, closes, replaces itself and starts the new version.

Updating from inside the app works in the portable `.exe` only.

## Build the portable .exe

```bash
npm install
npm run build:portable
```

The result is `dist/EmailSubManager-portable.exe`.

### Publish a release

1. Raise `version` in `package.json` (for example `1.1.0`).
2. Run `npm run build:portable`.
3. On GitHub, create a release with the tag `v1.1.0` (it must match the version).
4. Attach `dist/EmailSubManager-portable.exe` to the release.

Running apps find the new version through **Check for updates**.

## Project structure

```
main.js          Electron main process: window, data files, Excel export
renderer.js      The app's interface and logic
data-utils.js    Import / export and record helpers
updater.js       GitHub release check and self-update
index.html       Layout and styles
build/           App icon (icon.ico, icon.png, icon.svg)
docs/images/     README images
data/            Your data (not committed, not packaged)
```

## Built with

- [Electron](https://www.electronjs.org/)
- [ExcelJS](https://github.com/exceljs/exceljs) for `.xlsx` export
- Plain HTML, CSS and JavaScript, with no UI framework

## License

ISC
