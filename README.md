# Den

Den is a desktop app that wraps the Claude Code CLI in a calmer, more readable interface. The conversation renders as Markdown while it streams, a real terminal sits next to it, and every session lives in its own tab with a status you can read at a glance. Themes hot-reload, and a small mod host lets you extend the interface.

Built with Tauri v2 (Rust) and TypeScript, with one Node sidecar per session so a crash only takes down a single tab.

![Den: a streamed Markdown conversation next to a real terminal](docs/screenshots/01-hero.webp)

![A workspace with three projects, each tab showing its own status: running, needs input, done](docs/screenshots/02-onglets-statuts.webp)

![The settings screen: permission mode, layout, themes, shortcuts and status legend](docs/screenshots/05-reglages.webp)

## Requirements

- **macOS** — the only platform tested so far.
- **The `claude` CLI, version 2.1.291 or later**, installed and signed in with your own Claude subscription.
- **Node.js** and npm.
- **A Rust toolchain** and the [Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/) for macOS.

## Build from source

```sh
git clone https://github.com/Zoomma1/Den.git
cd Den
npm install
(cd sidecar && npm install)

# run in development
npm run tauri dev

# build the app bundle (Den.app only)
npm run build:app
```

The sidecar is compiled with Bun (`bun` required) and embedded in the app. The system `claude` CLI is required at runtime (minimum version: `MIN_CLAUDE_VERSION` in `sidecar/src/claudeBinary.ts`). `build:app` detects the macOS platform (arm64/x64) and checks that `bun` is installed. `externalBin` lives in `src-tauri/tauri.bundle.conf.json` (otherwise `cargo test` would require the binary), so a plain `tauri build` produces an app without sidecar.

The bundle is written to `src-tauri/target/release/bundle/macos/Den.app`.

## Configuration

Open the settings screen with the cog at the bottom of the sidebar, or with `⌘,`. It holds the default permission mode for new sessions, the layout preset and the theme, and lists the keyboard shortcuts and the status legend.

Preferences are stored in `settings.json`, next to the app state: at the repository root when you run `npm run tauri dev`, in the app's config folder for a built app. Themes are plain CSS files in a `themes/` folder next to it. Edit one and the change applies live; the settings screen can open that folder for you.

## Known limitation

The packaged app is not self-contained yet. The path to the sidecar (`sidecar/node_modules/.bin/tsx`) is fixed at compile time, so `Den.app` keeps depending on this repository staying where you built it. Standalone distribution is planned.

## Authentication and Anthropic

Den is an independent project, not affiliated with Anthropic. It drives the `claude` CLI you installed and signed in to; it never handles your credentials. Your use of Claude Code remains subject to Anthropic's terms.

Do not set `ANTHROPIC_API_KEY` in the environment Den runs in. An API key takes precedence over your subscription login and silently switches the session to API billing.

## License

Den's own code is released under the [MIT License](LICENSE).

Third-party components keep their own licenses:

- `@anthropic-ai/claude-agent-sdk` is proprietary software from Anthropic. It is installed from npm as a dependency and is not included in this repository.
- The bundled JetBrains Mono and Manrope fonts (via `@fontsource`) are under the SIL Open Font License 1.1.
