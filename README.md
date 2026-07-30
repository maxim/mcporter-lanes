# mcporter-lanes

A small [Pi](https://pi.dev) extension that gives every session its own private [MCPorter](https://github.com/steipete/mcporter) daemon lane. Concurrent agents can use MCP servers without sharing — and fighting over — the same server processes.

I made this because I wanted to use `safari-mcp` across multiple Pi sessions and subagents, but the MCP clients [kept stepping on one another](https://github.com/achiya-automation/safari-mcp/issues/76).

## Install

```bash
pi install npm:mcporter-lanes
```

Restart Pi after installing. The extension itself has no configuration.

## MCPorter setup

Configure each MCP server you want isolated with `"lifecycle": "keep-alive"`, and set a daemon idle timeout:

```jsonc
{
  "daemonIdleTimeoutMs": 300000,
  "mcpServers": {
    "your-server": {
      // Keep the rest of the server's configuration here.
      "lifecycle": "keep-alive"
    }
  }
}
```

Without keep-alive, MCPorter does not use its persistent daemon, so there is nothing for this extension to isolate. The idle timeout lets abandoned session daemons shut down; the example uses five minutes.

The extension supports macOS and Linux. It deliberately blocks Bash calls if it cannot verify that Pi's local built-in Bash tool is active or cannot create a private runtime directory.

## Subagents

Enable the extension in every subagent that uses MCPorter:

```yaml
---
extensions: [mcporter-lanes]
---
```

This works with process-spawned and in-process subagents. Each runtime gets its own lane, while `/reload` keeps the current runtime's lane stable.

## How it works

Before each local built-in Bash call, the extension injects a session-specific `MCPORTER_DAEMON_DIR`. Lanes live under a private, user-owned `0700` directory in `/tmp`; session identifiers are hashed rather than exposed in the path.

The environment change applies only to that Bash execution. It never mutates Pi's process-wide environment.

## Development

```bash
npm install
npm run check
npm pack --dry-run
```

Pi loads the TypeScript source directly, so there is no build step.

## License

[MIT](LICENSE)
