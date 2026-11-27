# obs_mcp_server

A minimal [MCP](https://modelcontextprotocol.io) server for OBS Studio, built on `obs-websocket` v5.

Zero npm dependencies: uses Node's built-in `WebSocket` client and `node:crypto`.

## Requirements

- Node.js 22 or newer (tested on 24.20; needs the global `WebSocket`)
- OBS Studio 28+ with the built-in WebSocket server enabled (tested on 33.0.1)

## OBS setup

1. Open OBS → **Tools → WebSocket Server Settings**
2. Tick **Enable WebSocket server**
3. Note the port (default `4455`)
4. Either keep **Enable Authentication** on and set a password, or turn it off

## Command line check

Before wiring it into an MCP client, verify the connection works:

```bash
node obs_client.js GetVersion
```

Expected output is the JSON payload from OBS:

```json
{
  "obsVersion": "33.0.1",
  "obsWebSocketVersion": "5.6.2",
  ...
}
```

If OBS is not running you get:

```text
ObsError: Cannot reach OBS at ws://127.0.0.1:4455 (is OBS running with WebSocket enabled?)
```

## MCP client configuration

Remote-free local server over stdio. Example for OpenCode (`opencode.json`):

```jsonc
{
  "mcp": {
    "servers": {
      "obs": {
        "type": "local",
        "command": ["node", "path/to/obs_mcp_server/server.js"],
        "environment": {
          "OBS_WS_URL": "ws://127.0.0.1:4455",
          "OBS_WS_PASSWORD": "{env:OBS_WS_PASSWORD}"
        }
      }
    }
  }
}
```

Example for Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "obs": {
      "command": "node",
      "args": ["path/to/obs_mcp_server/server.js"],
      "env": {
        "OBS_WS_URL": "ws://127.0.0.1:4455",
        "OBS_WS_PASSWORD": "your-password"
      }
    }
  }
}
```

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `OBS_WS_URL` | `ws://127.0.0.1:4455` | WebSocket endpoint |
| `OBS_WS_PASSWORD` | empty | Password from OBS WebSocket settings |

When `OBS_WS_PASSWORD` is not set, the client reads `server_password` from the local
OBS config (`%APPDATA%\obs-studio\plugin_config\obs-websocket\config.json`) so the
same secret does not have to be configured twice. Set the variable to override it.

## Tools

| Tool | Arguments | OBS requests |
|---|---|---|
| `obs_status` | — | `GetVersion`, `GetCurrentProgramScene`, `GetRecordStatus` |
| `obs_list_scenes` | — | `GetSceneList` |
| `obs_set_scene` | `scene` | `SetCurrentProgramScene` |
| `obs_record` | `action`: `start` / `stop` / `toggle` / `status` | `StartRecord`, `StopRecord`, `ToggleRecord`, `GetRecordStatus` |
| `obs_sources` | `scene` (optional) | `GetSceneItemList` |
| `obs_set_source` | `scene` (optional), `source`, `visible` | `GetSceneItemId`, `SetSceneItemEnabled` |

## Behavior notes

- The connection is established lazily on the first call and reused afterwards.
- If OBS is closed, tools return `isError: true` with a readable message instead of crashing the server.
- No background reconnect loop: nothing happens until you call a tool again.

## Protocol notes

- Transport: JSON-RPC 2.0 over stdio, one message per line, no `Content-Length` header.
- OBS handshake: `Hello` (op 0) → `Identify` (op 1) → `Identified` (op 2).
- Authentication (when enabled by OBS): `base64(sha256(base64(sha256(password + salt)) + challenge))`.
- Requests are op 6, responses op 7, matched by `requestId`.

## License

MIT
