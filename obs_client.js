"use strict";

// Minimal OBS WebSocket v5 client.
// Protocol: https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md
// Handshake: Hello (op 0) -> Identify (op 1) -> Identified (op 2).
// Requests: op 6, responses: op 7, events: op 5.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const OP = {
  HELLO: 0,
  IDENTIFY: 1,
  IDENTIFIED: 2,
  EVENT: 5,
  REQUEST: 6,
  REQUEST_RESPONSE: 7,
};

const DEFAULT_URL = "ws://127.0.0.1:4455";
const DEFAULT_TIMEOUT = 5000;

class ObsError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "ObsError";
    this.details = details;
  }
}

// OBS stores its WebSocket password in plain text here; reading it locally avoids
// having to duplicate the secret into environment variables.
function readObsPassword() {
  const appData = process.env.APPDATA;
  if (!appData) {
    return "";
  }
  const configPath = path.join(appData, "obs-studio", "plugin_config", "obs-websocket", "config.json");
  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return typeof config.server_password === "string" ? config.server_password : "";
  } catch {
    return "";
  }
}

class ObsClient {
  constructor(options = {}) {
    this.url = options.url || process.env.OBS_WS_URL || DEFAULT_URL;
    this.password = options.password ?? (process.env.OBS_WS_PASSWORD || readObsPassword());
    this.timeout = options.timeout || DEFAULT_TIMEOUT;

    this.socket = null;
    this.identified = false;
    this.nextRequestId = 1;
    this.pending = new Map();
  }

  connect() {
    if (this.socket && this.identified) {
      return Promise.resolve(this);
    }

    const socket = new WebSocket(this.url);
    this.socket = socket;

    return new Promise((resolve, reject) => {
      let settled = false;

      const timer = setTimeout(() => {
        fail(new ObsError(`Timed out connecting to OBS at ${this.url} (is OBS running?)`));
      }, this.timeout);

      const fail = (error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch {
          // ignore
        }
        reject(error);
      };

      socket.addEventListener("message", (event) => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }

        if (message.op === OP.HELLO && !this.identified) {
          try {
            this.sendIdentify(message.d);
          } catch (error) {
            fail(error);
          }
          return;
        }

        if (message.op === OP.IDENTIFIED) {
          this.identified = true;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(this);
          }
          return;
        }

        this.handleMessage(message);
      });

      socket.addEventListener("error", () => {
        fail(new ObsError(`Cannot reach OBS at ${this.url} (is OBS running with WebSocket enabled?)`));
      });

      socket.addEventListener("close", (event) => {
        this.identified = false;
        this.rejectPending(new ObsError("OBS closed the WebSocket connection"));
        if (!settled) {
          fail(new ObsError(`OBS closed the connection (code ${event.code})`));
        } else {
          this.socket = null;
        }
      });
    });
  }

  sendIdentify(hello) {
    const payload = { rpcVersion: 1, eventSubscriptions: 0 };

    const auth = hello && hello.authentication;
    if (auth) {
      if (!this.password) {
        throw new ObsError("OBS requires a password but OBS_WS_PASSWORD is empty");
      }
      payload.authentication = computeAuth(this.password, auth.salt, auth.challenge);
    }

    this.socket.send(JSON.stringify({ op: OP.IDENTIFY, d: payload }));
  }

  handleMessage(message) {
    if (message.op !== OP.REQUEST_RESPONSE) {
      return;
    }

    const data = message.d || {};
    const handler = this.pending.get(data.requestId);
    if (!handler) {
      return;
    }

    this.pending.delete(data.requestId);

    const status = data.requestStatus || {};
    if (status.result) {
      handler.resolve(data.responseData || {});
      return;
    }

    handler.reject(
      new ObsError(`OBS rejected ${data.requestType}: ${status.comment || `code ${status.code}`}`, status),
    );
  }

  rejectPending(error) {
    for (const [, handler] of this.pending) {
      handler.reject(error);
    }
    this.pending.clear();
  }

  async request(requestType, requestData = {}) {
    await this.connect();

    const requestId = String(this.nextRequestId++);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new ObsError(`OBS request ${requestType} timed out`));
      }, this.timeout);

      this.pending.set(requestId, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      this.socket.send(
        JSON.stringify({ op: OP.REQUEST, d: { requestType, requestId, requestData } }),
      );
    });
  }

  close() {
    this.rejectPending(new ObsError("OBS client closed"));
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // ignore
      }
    }
    this.socket = null;
    this.identified = false;
  }
}

function computeAuth(password, salt, challenge) {
  const secret = crypto.createHash("sha256").update(password + salt).digest("base64");
  return crypto.createHash("sha256").update(secret + challenge).digest("base64");
}

module.exports = { ObsClient, ObsError };

// Standalone debugging: node obs_client.js GetVersion
if (require.main === module) {
  const requestType = process.argv[2] || "GetVersion";
  const client = new ObsClient();
  client
    .request(requestType)
    .then((data) => {
      console.log(JSON.stringify(data, null, 2));
      client.close();
    })
    .catch((error) => {
      console.error(`${error.name}: ${error.message}`);
      client.close();
      process.exitCode = 1;
    });
}
