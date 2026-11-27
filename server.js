"use strict";

// Minimal MCP server (stdio transport) for OBS Studio.
// Each JSON-RPC message is one line of stdout/stdin; no Content-Length framing.

const readline = require("node:readline");
const { ObsClient, ObsError } = require("./obs_client");

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "obs_mcp_server", version: "0.1.0" };

const client = new ObsClient();

const TOOLS = [
  {
    name: "obs_status",
    description: "Report OBS version, current scene and recording state.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "obs_list_scenes",
    description: "List all scenes in OBS, in display order.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "obs_set_scene",
    description: "Switch the program (output) scene.",
    inputSchema: {
      type: "object",
      properties: { scene: { type: "string", description: "Scene name" } },
      required: ["scene"],
      additionalProperties: false,
    },
  },
  {
    name: "obs_record",
    description: "Start, stop or toggle recording.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "stop", "toggle", "status"] },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "obs_sources",
    description: "List scene items of a scene (defaults to the current program scene).",
    inputSchema: {
      type: "object",
      properties: { scene: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "obs_set_source",
    description: "Show or hide a scene item.",
    inputSchema: {
      type: "object",
      properties: {
        scene: { type: "string", description: "Scene name, defaults to the current program scene" },
        source: { type: "string", description: "Scene item (source) name" },
        visible: { type: "boolean" },
      },
      required: ["source", "visible"],
      additionalProperties: false,
    },
  },
];

async function waitForRecordState(expected, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  let record = await client.request("GetRecordStatus");
  while (expected !== null && record.outputActive !== expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    record = await client.request("GetRecordStatus");
  }
  return record;
}

const HANDLERS = {
  async obs_status() {
    const version = await client.request("GetVersion");
    const scene = await client.request("GetCurrentProgramScene");
    const record = await client.request("GetRecordStatus");

    return {
      obsVersion: version.obsVersion,
      websocketVersion: version.obsWebSocketVersion,
      currentScene: scene.sceneName,
      recording: record.outputActive,
      recordingTimecode: record.outputTimecode,
      recordingBytes: record.outputBytes,
    };
  },

  async obs_list_scenes() {
    const data = await client.request("GetSceneList");
    return {
      currentScene: data.currentProgramSceneName,
      scenes: (data.scenes || []).map((entry) => entry.sceneName),
    };
  },

  async obs_set_scene(args) {
    await client.request("SetCurrentProgramScene", { sceneName: args.scene });
    return { currentScene: args.scene };
  },

  async obs_record(args) {
    const action = args.action || "status";

    let expected = null;
    if (action === "start") {
      await client.request("StartRecord");
      expected = true;
    } else if (action === "stop") {
      await client.request("StopRecord");
      expected = false;
    } else if (action === "toggle") {
      await client.request("ToggleRecord");
    } else if (action !== "status") {
      throw new ObsError(`Unknown action: ${action}`);
    }

    // OBS flips outputActive asynchronously, so a status read right after the
    // command still reports the previous state. Poll briefly before answering.
    const record = await waitForRecordState(expected);
    return {
      recording: record.outputActive,
      timecode: record.outputTimecode,
      bytes: record.outputBytes,
    };
  },

  async obs_sources(args) {
    const sceneName = args.scene || (await client.request("GetCurrentProgramScene")).sceneName;
    const data = await client.request("GetSceneItemList", { sceneName });

    return {
      scene: sceneName,
      items: (data.sceneItems || []).map((item) => ({
        id: item.sceneItemId,
        name: item.sourceName,
        enabled: item.sceneItemEnabled,
      })),
    };
  },

  async obs_set_source(args) {
    const sceneName = args.scene || (await client.request("GetCurrentProgramScene")).sceneName;
    const idData = await client.request("GetSceneItemId", {
      sceneName,
      sourceName: args.source,
    });

    await client.request("SetSceneItemEnabled", {
      sceneName,
      sceneItemId: idData.sceneItemId,
      sceneItemEnabled: Boolean(args.visible),
    });

    return { scene: sceneName, source: args.source, visible: Boolean(args.visible) };
  },
};

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleRequest(message) {
  const { id, method, params } = message;

  if (method === "initialize") {
    reply(id, {
      protocolVersion: (params && params.protocolVersion) || PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });
    return;
  }

  if (method === "ping") {
    reply(id, {});
    return;
  }

  if (method === "tools/list") {
    reply(id, { tools: TOOLS });
    return;
  }

  if (method === "tools/call") {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    const handler = HANDLERS[name];

    if (!handler) {
      replyError(id, -32601, `Unknown tool: ${name}`);
      return;
    }

    try {
      const result = await handler(args);
      reply(id, {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        isError: false,
      });
    } catch (error) {
      const text = error instanceof ObsError ? error.message : String(error && error.message);
      reply(id, {
        content: [{ type: "text", text: `Error: ${text}` }],
        isError: true,
      });
    }
    return;
  }

  replyError(id, -32601, `Unknown method: ${method}`);
}

function main() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }

    // Notifications (no id) need no response.
    if (message.id === undefined || message.id === null) {
      return;
    }

    handleRequest(message).catch((error) => {
      replyError(message.id, -32603, String(error && error.message));
    });
  });

  rl.on("close", () => {
    client.close();
    process.exit(0);
  });
}

main();
