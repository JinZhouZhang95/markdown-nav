# MD Nav

**A local Markdown reader for Edge / Chrome**
Folder tree sidebar, outline, full-text search and in-place editing — turn the browser into a comfortable Markdown library.

[中文](README.md) · [Install](#install) · [Features](#features) · [Privacy and permissions](#privacy-and-permissions) · [Development](#development) · [License](#license-and-credits)

![MD Nav: the file tree of the current folder on the left, rendered Markdown on the right](docs/screenshot-light.png)

## Why

Opening a local `.md` file in a browser is a lonely experience: you cannot see what else lives in the folder, every link click reloads the page, and there is no outline or search. MD Nav takes over these pages: the file tree on the left, the rendered document on the right, and every file or link switch happens in place. All rendering is done locally; nothing is uploaded.

## Features

### Folder tree sidebar

- Two tabs, **Folder** and **Outline**; toolbar buttons for new folder, refresh, an eye toggle (show all files; hidden items are dimmed) and search.
- Root path bar: shows the current root, accepts a path to switch roots, `↑` goes up one level, and hovering a folder shows `⌂` to make it the root. On a full-page open (address bar, new tab, F5) the root is the folder of the file in the address bar. An in-page switch to another file does not change it.
- Click to expand or collapse, double-click to open the folder index page. The `⋯` button on each row and the context menu offer: copy absolute path, rename (undoable), new folder, delete (confirmed inside the menu).

### Reading

- **In-page navigation.** The new file is read first and swapped in at once: no full reload, no flash of raw text, the sidebar is not rebuilt. On `file://` pages the current file is recorded in `#mdn=`, so it shows in the address bar, survives F5 and works with Back / Forward.
- **Outline.** Heading tree; the current section is highlighted while you scroll, click to jump.
- **Full-text search.** Recursively scans file names and contents of Markdown and txt files under the root; click a result to open it in place with the matches highlighted. `/` focuses the search box, `Esc` closes it.
- **Title bar.** Relative path, type · lines · size, auto-refresh indicator; render / source switch, code wrap, outline, theme, back to top.
- **In-place preview of non-Markdown files.** Images, audio and video are shown directly; PDF uses the browser's reader; HTML can switch between a sandboxed preview and source; DOCX is converted to HTML; other text files get syntax highlighting; binaries show a notice.

![Dark theme with the outline panel](docs/screenshot-dark.png)

### Editing

- Edit local text files in place: `Ctrl+S` saves, keeping the file's BOM and line-ending style (a CRLF file stays CRLF).
- Before saving, the on-disk file's SHA-256 is compared; if another program changed it, saving is refused with a **Reload | Copy text** notice.
- Drafts are kept per file for the lifetime of the page, so you can switch files and come back; a full reload asks first when there are unsaved changes.
- Editable files: UTF-8 text in a local folder, a single line-ending style, at most 256 KiB, not inside `.git`.

### Markdown rendering

- GFM, footnotes, definition lists, abbreviations, `==mark==`, `++insert++`, sub- and superscript, task lists, emoji, `[[toc]]`, multi-line and merged-cell tables, GitHub alerts `> [!NOTE]`, FrontMatter metadata, `$math$` (KaTeX) and Mermaid diagrams. Each can be switched off in the settings.
- Code blocks are highlighted with highlight.js (C/C++, Python, PowerShell, Verilog, VHDL, ARM assembly and more) and get a copy button.
- Raw HTML is sanitized with DOMPurify; bare tags that would swallow the rest of the document (`<title>`, `<script>`, …) are escaped as text.
- Auto-refresh when files change; relative links and images are rewritten to absolute ones; external links open in a new tab.

### More

- Handled file types: `.md .markdown .mdown .mkd .mkdn .mdx .mdc`, plus `.txt` (optional); `file:///folder/` URLs and http(s) directory listings render as folder pages.
- **Open local file** in the extension popup, or drop an `.md` file onto the viewer page.
- Theme (system / light / dark), font, font size, content width, sidebar width (drag the edge), hide the sidebar; UI in Chinese and English.

## Install

Requires Node.js 22 or later.

1. Clone or download this repository and run inside it:

   ```
   npm install
   npm run build
   ```

   The extension is built into `ext/`. If `NODE_ENV=production` is set on your machine, use `npm install --include=dev` instead.

2. Open `edge://extensions` (`chrome://extensions` on Chrome), enable **Developer mode**, click **Load unpacked** and select the `ext` folder.
3. Open the extension's **Details** and turn on **Allow access to file URLs**. Reading local folders needs this; the sidebar tells you when it is missing.
4. Open any local `.md` file from the address bar.

The extension is not published to a store. After pulling source changes, run `npm run build` again and click **Reload** on the extensions page.

## Privacy and permissions

- **No network, no data collection.** KaTeX, Mermaid, mammoth and the rest are bundled; everything renders on your machine.
- **Only two permissions.** `storage` keeps settings; `scripting` injects on demand — every page first gets a ~2 KB probe script, and the main bundle is injected only after the page is confirmed to be Markdown. Host permissions `file:///*` and `*://*/*` are used to read pages and directory listings.
- **Writing goes through the browser's File System Access API.** New folder, rename, delete and save all require you to pick the root folder in the browser's own dialog and click **Allow** the first time; the extension gets no other write access.

## Known limitations

- Chromium-based browsers only (Edge / Chrome 110 and later).
- File-writing features work on local folders only; rename relies on `FileSystemHandle.move()`; there is no drag-and-drop move; under http(s) roots the context menu only offers copying the path.
- Browsers do not allow `file://` pages to change the address path, so the current file lives in `#mdn=`, followed by the heading anchor if any.
- http(s) directory listings are recognised only when the title starts with "Index of" or "Directory listing for", or the page contains Chromium's `#tbody`.
- Read limits: 2 MB for text, 10 MB for DOCX; anything beyond is not read.

## Development

```
src/
  loader.js            Probe script injected into every page; asks the background to inject the bundle
  background/          On-demand injection, file and directory reads (file:// listings come from a hidden iframe)
  content/             Main bundle: render pipeline, sidebar, view and title bar, per-type previews, editor, styles
  viewer/              Extension page viewer (open local file / drop)
  shared/              Settings, i18n, listing parser, FrontMatter, text-edit rules, utilities
  pages/, manifest.json  Popup, options and viewer pages, plus the extension manifest
_locales/              zh_CN / en
tools/gen-icons.py     Icon generator (PIL)
test/                  End-to-end and real-environment tests (load ext/)
tests/                 Unit tests for pure logic
docs/                  Screenshots used by the READMEs
```

| Command | What it does |
|---|---|
| `npm run build` | Bundles into `ext/` with esbuild; `MINIFY=1` to minify |
| `npm test` | Unit tests |
| `npm run e2e` | End-to-end: headless Edge loads `ext/` and checks rendering, sidebar, search, editing and more against a local HTTP site and `file://` fixtures |
| `npm run real` | Real-environment check of file-writing features: a headed Edge driven by UI automation through the system's folder picker. Switch to an English input method first |

The end-to-end and real-environment tests run on Windows with Edge.

## License and credits

[MIT](LICENSE).

The interaction design of the sidebar, title bar and in-place editing follows, and is partly ported from, [pi-web](https://github.com/agegr/pi-web) (MIT); icon paths come from pi-web and [Lucide](https://lucide.dev) (ISC). See [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) for the full notices.
