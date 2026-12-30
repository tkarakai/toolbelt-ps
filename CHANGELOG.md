# Changelog

## Unreleased

## 0.4.4 — 2026-12-30
- Rebuilt with updated development dependencies (Bun types 1.5, TypeScript 7.1). What Processes does is unchanged.

## 0.4.3 — 2026-12-22
- Processes' Settings page moves out of its tabs into ToolBelt's Settings → Plugin settings, opened by the cog in Processes' header, with ToolBelt 0.46.0 or newer; its ⌘S tab shortcut goes with it. Removing the `running` command still opens it from the plugin manager. Older ToolBelt versions keep it as a tab.

## 0.4.2 — 2026-12-21
- Built with ToolBelt SDK 0.39.0 (was 0.19.0); the minimum ToolBelt version is still 0.20.0. Each screen declares itself a tab, which the newer SDK requires, so Processes, Kept and Settings stay where they are. Nothing you see changes.

## 0.4.1 — 2026-12-12
- Built with ToolBelt SDK 0.19.0 (was 0.17.0). An agent's change to one of its fields is refused, instead of overwriting it, when the field changed since the agent read it (with ToolBelt 0.27.0).

## 0.4.0 — 2026-12-07
- Requires ToolBelt 0.20.0 or newer (public SDK 0.17.0). The menu bar popover now shows the coding agents that are waiting for you, in ToolBelt's one list with every other tool's items, instead of Processes' own quick view of running processes. Each waiting Claude Code session, or T3 Code thread with a question for you, is one item: its session name or folder, which tool is waiting and since when, and its folder and branch when opened. Its button, Jump to terminal (or Open T3 Code), brings that terminal or T3 Code to the front, and the link opens Processes with that row selected. Ordinary processes, and agents that are working or idle, are not listed there; the Processes tab still shows everything. Waiting agents also count beside the menu bar icon and show under “For you” on paired devices.
- Processes finds Claude Code's “waiting for you” status in `CLAUDE_CONFIG_DIR` when that is set, not only in `~/.claude`.
- Processes checks a server's port with one quiet HEAD request instead of loading its page, so local servers no longer see a page visit from Processes. Links and Open show the address, such as `localhost:3000`, instead of the page title. A server that refuses HEAD still gets Open, and app and system services' ports are checked only while All services shows them.

## 0.3.1 — 2026-11-29
- Processes marks its Peek and Keep dialogs, and everything that runs a command in your terminals or changes your shell setup, as yours alone: no AI agent is offered them, even if Processes is opened to agents later. Processes still isn't offered to AI agents.

## 0.3.0 — 2026-11-28
- Requires ToolBelt 0.10.0 or newer (plugin protocol 3, public SDK 0.7.0). Processes declares what each of its actions does: opening a terminal, app, browser or Finder, starting a kept command, restarting and installing the terminal UI reach outside ToolBelt; Stop, Force stop, Forget and removing the terminal UI are destructive. ToolBelt's change journal records them. Processes still isn't offered to AI agents.

## 0.2.0 — 2026-11-26
- Requires ToolBelt 0.6.0 or newer. Search, the Agent and State filters, Your Work / All services and Grouped / Flat are now saved by ToolBelt and stay the same wherever you open Processes, such as on a paired device. Upgrading keeps the choices you had.
- Build with public SDK 0.4.0 (plugin protocol 2).

## 0.1.8 — 2026-11-25
- Keep Processes away from AI agents. ToolBelt's agent interface (Settings → Agents) doesn't list Processes or let agents read it, because its rows and kept commands can contain command lines, environment values and paths. Older ToolBelt versions ignore this.

## 0.1.7 — 2026-11-15
- Fix Processes stopping with “Invalid protocol message: Protocol complexity limit” once a long list had been open a while. Sparklines show the latest 16 samples and appear only in the CPU and Memory cells, not again in the row details, which roughly halves what a long list sends. If a list is still too big, Processes leaves out sparklines, then details of nested rows, then all details, and says so in the summary. As a last resort it lists fewer rows, never none.

## 0.1.6 — 2026-11-15
- Show T3 Code threads. Agents T3 Code runs show their thread's title instead of the first prompt, and they show “waiting for you” while T3 Code waits for an answer. T3 Code stops an idle thread's agent, so open threads that have no process are listed too, under T3 Code and their folder, as “not running” or snoozed. Peek shows a Claude Code thread's conversation, and Open T3 Code (or Jump, for a running agent) brings T3 Code to the front. Processes reads T3 Code's database read-only.

## 0.1.5 — 2026-11-15
- Fix Processes stopping with “Invalid protocol message” when a job had a very deep process tree, such as a test runner many shells down. Jobs keep eight levels of nesting and list deeper processes under the last level.
- Sort the Processes table by port, ascending or descending, in both layouts. Ascending uses each job's lowest port and descending its highest. Jobs without a port go last either way. In the grouped layout, sections and folders follow the same order.

## 0.1.4 — 2026-11-15
- Add a Grouped / Flat switch beside the scope. Flat lists every job in one table with App, Folder and Branch columns that can be sorted, resized and reordered like the others. Each layout remembers its own columns, and the selected row stays selected when you switch.
- Build with public SDK 0.3.4. No change in required Toolbelt version.

## 0.1.3 — 2026-11-14
- Show listening ports in the Processes table again. Toolbelt hides cell chips in narrow columns, so ports are now plain monospace text (first two, then +N), and the row details list every port under Network.
- Adopt Toolbelt column layout: Process follows the window width while Ports, CPU, Memory and Up keep fixed default widths. Columns can be resized (double-click a divider to reset) and reordered by dragging; Toolbelt remembers both. Requires Toolbelt 0.3.5 or newer and public SDK 0.3.3.

## 0.1.2 — 2026-11-12
- Require Toolbelt 0.3.1 for explained toolbar controls and adopt source-pinned release retries with serialized publication.

- Replace Show apps with Your Work / All services scope segments and explanations on hover or keyboard focus.

## 0.1.1 — 2026-11-11
- Align section and folder memory totals with the Memory column in the Processes table. Requires Toolbelt 0.2.2 or newer.

## 0.1.0 — 2026-11-11
- Non-interactive release PR preparation and verified CI publication through the shared SDK release tooling.

- Self-contained Processes packages include the engine, TUI, assets and SDK runtime without requiring sibling source checkouts.
- Installed terminal launchers follow the active Processes package and report disabled or removed packages clearly.
- Live terminal helper leases retain in-use package payloads during cleanup.
- Saved commands, notes, environment settings and preferences use managed plugin data; explicit snapshot import supports disposable profiles.
- Declared SDK handoff actions preserve native terminal focus ordering through the generic host.
