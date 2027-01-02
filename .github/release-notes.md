<!--
Notes for the next fork release. Before pushing to main, replace the list below with the user-facing
changes since the last stable release, one bullet each: "- **Short name.** What the user can do now."
Leave out tests, docs, internal work and changes that came from upstream. The app shows these bullets
in its update popup. If this file has not changed since the previous release, the release lists the
fork's feat, fix and perf commits instead.
-->

- **MCP servers.** A server that failed to start is checked again on later turns, and you can refresh servers yourself.
- **Thread minimap.** It marks every message you sent in a long thread and leaves out system messages.
- **New threads.** The start screen shows the project's icon and the machine it runs on.
- **Remote updates.** Update gateway-managed servers in the app while keeping their tunnel and handoff settings. Servers started by the desktop app over SSH no longer ask for a manual update.
- **macOS sign-in.** Desktop sign-in now stores tokens through the Keychain helper to avoid repeated Keychain prompts.
- **Antigravity.** Background commands stay in progress until they finish.
- **Delegated tasks.** The parent thread gets an update when a delegated task hits a usage limit and its automatic retry is at least an hour away.
- **Release notes.** Releases and the update popup now list what changed in this fork.
