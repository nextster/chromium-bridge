#!/usr/bin/env node
import process from "node:process";
import { createInterface } from "node:readline/promises";
import { connectControl, controlEndpoint } from "./control-endpoint.mjs";
import { INSTALL_MESSAGE, readinessStep } from "./readiness.mjs";

const endpoint = controlEndpoint();
const socketPath = endpoint.path;
const [command, ...args] = process.argv.slice(2);

try {
  await main(command, args);
} catch (error) {
  console.error(friendlyError(error));
  process.exitCode = 1;
}

async function main(name, argv) {
  switch (name) {
    case "status":
      return print(await request("host.status"));
    case "ready":
      return reportReadiness();
    case "host-info":
      return print(await request("host.info"));
    case "extension-reload":
      return print(await extension("runtime.reload"));
    case "providers":
      return print(await request("providers.list"));
    case "arc-spaces":
      return print(await request("arc.spaces.list"));
    case "arc-focus-space":
      return print(await request("arc.space.focus", { spaceId: required(argv[0], "space id") }));
    case "arc-request-access": {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        throw new Error("Request Arc automation access from an interactive terminal.");
      }
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = await terminal.question("Ask macOS to allow Chromium Bridge to control Arc? [y/N] ");
        if (answer.trim().toLowerCase() !== "y") return;
      } finally {
        terminal.close();
      }
      return print(await request("arc.access.request"));
    }
    case "tabs":
      return print(await extension("tabs.list"));
    case "active":
      return print(await extension("tabs.active"));
    case "navigate":
      return print(await extension("tab.navigate", { url: required(argv[0], "url"), tabId: argv[1] || "active" }));
    case "reload":
      return print(await extension("tab.reload", { tabId: argv[0] || "active" }));
    case "eval":
      return print(await extension("script.execute", scriptArgs(argv, "USER_SCRIPT")));
    case "eval-main":
      return print(await extension("script.execute", scriptArgs(argv, "MAIN")));
    case "managed-script-list":
      return print(await request("managedScripts.list"));
    case "managed-script-get":
      return print(await request("managedScripts.get", { id: required(argv[0], "managed script id") }));
    case "managed-script-upsert":
      return print(await request("managedScripts.upsert", parseJson(
        required(argv.join(" "), "managed script JSON"),
        "managed script JSON"
      )));
    case "managed-script-enable":
      return print(await request("managedScripts.enable", {
        id: required(argv[0], "managed script id"),
        enabled: booleanArgument(argv[1], "enabled")
      }));
    case "managed-script-remove":
      return print(await request("managedScripts.remove", { id: required(argv[0], "managed script id") }));
    case "cookies":
      return print(await extension("cookies.getAll", cookieArgs(argv)));
    case "capture-start":
      return print(await extension("capture.start", captureArgs(argv)));
    case "capture-stop":
      return print(await extension("capture.stop"));
    case "capture-status":
      return print(await extension("capture.status"));
    case "debug-attach":
      return print(await extension("debugger.attach", { tabId: argv[0] || "active" }));
    case "debug-detach":
      return print(await extension("debugger.detach", { tabId: argv[0] || "active" }));
    case "command":
      return print(await extension(required(argv[0], "extension command"), parseJson(argv[1] || "{}", "command params")));
    case "events":
      return print(await request("events.list", { limit: Number(argv[0] || 100) }));
    case "clear":
      return print(await request("events.clear"));
    case "purge":
      return print(await request("captures.purge"));
    case "curl": {
      const script = await request("curl.render");
      process.stdout.write(script.endsWith("\n") ? script : `${script}\n`);
      return;
    }
    default:
      usage();
  }
}

// One line and an exit code, so installers and agents can poll without
// parsing the status JSON. A missing host means the extension is not connected.
async function reportReadiness() {
  let step;
  try {
    step = readinessStep((await request("host.status")).extension);
  } catch (error) {
    if (!["ENOENT", "ECONNREFUSED"].includes(error?.code) && !/Timed out/.test(error?.message || "")) throw error;
    step = { ready: false, message: INSTALL_MESSAGE };
  }
  console.log(step.message);
  if (!step.ready) process.exitCode = 2;
}

function extension(commandName, params = {}) {
  return request("extension.command", { command: commandName, params });
}

function scriptArgs(argv, world) {
  const tabId = argv[0] || "active";
  const code = argv.slice(1).join(" ");
  return { tabId, code: required(code, "JavaScript source"), world };
}

function cookieArgs(argv) {
  const positional = [];
  const params = { includeSecrets: false };
  for (const arg of argv) {
    if (arg === "--raw") params.includeSecrets = true;
    else positional.push(arg);
  }
  if (positional[0]) params.url = positional[0];
  if (positional[1]) params.domain = positional[1];
  return params;
}

function captureArgs(argv) {
  const params = { includeSecrets: false, urlPattern: "", allUrls: false, captureRequestBody: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--raw") params.includeSecrets = true;
    else if (arg === "--body") params.captureRequestBody = true;
    else if (arg === "--no-body") params.captureRequestBody = false;
    else if (arg === "--all-urls") params.allUrls = true;
    else if (arg === "--filter") params.urlPattern = required(argv[++index], "capture filter");
    else throw new Error(`Unknown capture argument: ${arg}`);
  }
  return params;
}

function request(method, params = {}, timeoutMs = 30000) {
  const id = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return connectControl(endpoint).then(socket => new Promise((resolve, reject) => {
    let buffered = "";
    let settled = false;

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    };

    socket.setTimeout(timeoutMs, () => finish(new Error(`Timed out waiting for ${method}`)));
    socket.on("data", chunk => {
      buffered += chunk;
      const newline = buffered.indexOf("\n");
      if (newline < 0) return;
      try {
        const response = JSON.parse(buffered.slice(0, newline));
        if (response.id !== id) throw new Error("Control response id mismatch");
        if (!response.ok) throw new Error(response.error || "Control request failed");
        finish(null, response.result);
      } catch (error) {
        finish(error);
      }
    });
    socket.once("error", error => finish(error));
    socket.write(`${JSON.stringify({ id, method, params })}\n`);
  }));
}

function parseJson(value, label) {
  try {
    const result = JSON.parse(value);
    if (!result || Array.isArray(result) || typeof result !== "object") throw new Error("expected an object");
    return result;
  } catch (error) {
    throw new Error(`Invalid ${label}: ${error.message}`);
  }
}

function booleanArgument(value, label) {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${label} must be true or false`);
}

function required(value, label) {
  if (!String(value || "").trim()) throw new Error(`Missing ${label}`);
  return value;
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

function friendlyError(error) {
  if (["ENOENT", "ECONNREFUSED"].includes(error?.code)) {
    return `Chromium Bridge is unavailable at ${socketPath}. Start your browser and reload the Chromium Bridge extension.`;
  }
  return String(error?.message || error);
}

function usage() {
  console.log(`Usage:
  chromium-bridge status
  chromium-bridge ready
  chromium-bridge host-info
  chromium-bridge extension-reload
  chromium-bridge providers
  chromium-bridge arc-spaces
  chromium-bridge arc-focus-space <space-id>
  chromium-bridge arc-request-access
  chromium-bridge tabs
  chromium-bridge active
  chromium-bridge navigate <url> [tabId]
  chromium-bridge reload [tabId]
  chromium-bridge eval <tabId|active> <javascript>
  chromium-bridge eval-main <tabId|active> <javascript>
  chromium-bridge managed-script-list
  chromium-bridge managed-script-get <id>
  chromium-bridge managed-script-upsert '<json-object>'
  chromium-bridge managed-script-enable <id> <true|false>
  chromium-bridge managed-script-remove <id>
  chromium-bridge cookies [url] [domain] [--raw]
  chromium-bridge capture-start (--filter <substring> | --all-urls) [--body] [--raw]
  chromium-bridge capture-stop
  chromium-bridge capture-status
  chromium-bridge debug-attach [tabId|active]
  chromium-bridge debug-detach [tabId|active]
  chromium-bridge command <extension-command> [json-params]
  chromium-bridge events [limit]
  chromium-bridge clear
  chromium-bridge purge
  chromium-bridge curl
`);
}
