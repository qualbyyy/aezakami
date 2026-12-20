# AezakamiAI — AGENTS.md

Public web chat (`https://chat.qualby.ru/`) and Tauri v2 desktop client releases (`https://github.com/qualbyyy/aezakami`).

## Repo Layout & Single Source of Truth
- **Web Chat UI (root)**: `index.html`, `style.css`, `app.js`, `providers.js`, `markdown.js`, `config.js`, `sw.js`, `manifest.webmanifest`, `favicon.svg`, `CNAME` (`chat.qualby.ru`).
  - Current service worker cache: **`sw.js`** (`aezakami-chat-v51+`). Always bump `?v=N` in `index.html` and `CACHE_NAME` in `sw.js` when editing UI assets.
  - **UI Invariant (No Native Browser Controls, Strict M3 Expressive)**: Never render raw native browser `<select>`, `<datalist>`, checkboxes, `<input type="number">` spin arrows, or unstyled browser form chrome. Always use official Material 3 Expressive controls (Exposed Dropdown Menu `.m3-select`, `.switch-card` / `.toggle-wrap`, `.m3-segmented-tabs`, `type="text" inputmode="decimal|numeric"`). Never use makeshift pill chips for provider/option selectors — use `.m3-select` dropdowns instead.
  - **Legacy `/home/qualbyy/Проекты/bio/chat/` is redirect-only** — never copy or edit UI files there.
- **Desktop Client (`desktop/`)**: Tauri v2 wrapper around this web UI (`scripts/sync-ui.mjs` copies UI from `..` into `dist/`, injects `src/desktop-agent.css` and `src/desktop-agent.js`, disables SW inside Tauri).
  - Latest release tag: **`v0.1.2`** (GitHub Actions: `.github/workflows/release.yml` builds Linux `deb`/`rpm`/`AppImage` on `ubuntu-22.04` and Windows `nsis`/`msi` on `windows-latest`).
  - Keep `desktop/package.json`, `desktop/src-tauri/tauri.conf.json`, `desktop/src-tauri/Cargo.toml`, and `desktop/src-tauri/Cargo.lock` versions synced before tagging `v*`.
  - Keep `desktop/src-tauri/Cargo.lock` committed and `productName` / `shortDescription` strictly ASCII for WiX MSI builds.
- **Backend / Worker (separate private repo)**: `/home/qualbyy/Проекты/nethers-gemini` (`https://nethers-gemini.qualbyy.workers.dev`).
  - Note: `nethers-gemini/desktop/` is also used locally for dev builds — always check `git status` and diff both copies before syncing so `v0.1.1` hardening and icons aren't lost.

## Checks
- `node --check app.js && node --check providers.js && node --check sw.js && node --check desktop/src/desktop-agent.js`
- `node desktop/scripts/sync-ui.mjs`
- `python3 -c "import yaml; yaml.safe_load(open('.github/workflows/release.yml'))"`
- `git diff --check`

## Publishing
- Web UI deploys automatically via GitHub Pages on push to `main` (`https://chat.qualby.ru/`).
- Desktop releases publish automatically via `.github/workflows/release.yml` on pushing a `v*` tag (e.g. `v0.1.2`).
