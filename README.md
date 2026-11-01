# Den

A desktop app that wraps [Claude Code](https://code.claude.com): a streamed Markdown conversation, an integrated terminal and session tabs in one window, built for people who live in Claude Code all day.

<!-- TODO screenshot: conversation + terminal (side by side) -->
<!-- TODO screenshot: session tabs and the Agents overlay -->
<!-- TODO screenshot: settings screen -->

## What you get

- **Conversation** rendered as Markdown as it streams, with readable tool calls and plan mode, and permission requests answered in place.
- **Integrated terminal** (a real PTY: vim, colors and resizing work) next to the conversation.
- **Session tabs** grouped by workspace and project, with live status dots, one draft per tab, and a panel listing every session and its sub-agents.
- **Mods**: Den attaches to the `claude` you already have as a desktop surface, so Claude Code mods render in Den.
- **Settings**: default permission mode, layout, themes (plain CSS files you can edit, reloaded live), keyboard shortcuts and status legend.

## Requirements

- **macOS** (the only platform tested so far).
- **Claude Code CLI** `>= 2.1.291`, installed and signed in with your Claude subscription (`claude` must be on your `PATH`).
- **Node.js** (the session sidecar runs on it).
- **Rust toolchain** and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for macOS.

## Build from source

```bash
git clone https://github.com/Zoomma1/Den.git
cd Den
npm install
npm --prefix sidecar install
npm run tauri dev
```

Run the tests with `npx vitest run` (TypeScript) and `cargo test` from `src-tauri/` (Rust).

> [!WARNING]
> A packaged app (`npm run tauri build`) still depends on the repository staying where it was built: the sidecar path is fixed at compile time. Packaging the sidecar so the app is self-contained is planned but not done, so for now run Den with `npm run tauri dev`.

## Authentication

No `ANTHROPIC_API_KEY` is ever passed to the app: sign-in goes through the `claude` CLI and your subscription.

Den is an independent project, not affiliated with Anthropic. It drives the `claude` CLI you installed and signed in; it never handles your credentials. Your use of Claude Code stays subject to [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance).

## Configuration

Preferences live in `settings.json` (default permission mode, layout preset, theme), next to the app state. Open the settings screen with the cog in the sidebar or `Cmd+,`. Themes are CSS files in the `themes/` folder, which the settings screen can open for you.

## License

[MIT](LICENSE). Den depends on the proprietary [`@anthropic-ai/claude-agent-sdk`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk), which is installed by `npm` and not covered by this license. Fonts (JetBrains Mono, Manrope) are under the SIL Open Font License 1.1.
