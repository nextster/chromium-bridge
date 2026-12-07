import process from "node:process";
import { randomUUID } from "node:crypto";
import { PRODUCT_VERSION } from "./constants.mjs";
import { connectControl, controlEndpoint } from "./control-endpoint.mjs";

const SERVER_NAME = "chromium-bridge";
const SERVER_VERSION = PRODUCT_VERSION;
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const endpoint = controlEndpoint();
const socketPath = endpoint.path;
const refMaps = new Map();
const refStoreKey = `chromiumBridgeRefs_${randomUUID()}`;
const enteredValues = new Set();
let snapshotSequence = 0;
const ownedTabIds = new Set();
let controlClient;

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
};
const browserMutation = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true
};
const managedMutation = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
};
const managedRemoval = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true
};
const consequential = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true
};

const tools = [
  tool("status", "Troubleshoot Chromium Bridge availability and capture state. Routine page work should start with snapshot instead.", {}, readOnly),
  tool("reload_extension", "Reload Chromium Bridge after its local files are updated. The bridge disconnects briefly while the browser restarts the extension.", {}, browserMutation),
  tool("providers", "Discover optional browser-specific capabilities when a task explicitly needs them.", {}, readOnly),
  tool("arc_list_spaces", "Inspect Arc-specific Spaces and their contents. For ordinary tabs use list_tabs and new_tab. This call leaves focus unchanged and reports missing macOS permission without prompting.", {}, readOnly),
  tool("arc_focus_space", "Focus an Arc Space only when the user explicitly requests the focus change. Reports missing macOS permission without prompting.", {
    spaceId: stringProperty("Arc Space id returned by arc_list_spaces.")
  }, consequential, ["spaceId"]),
  tool("list_tabs", "List ordinary browser tabs through the Chromium extension, including in Arc. Before opening a known site, reuse a matching inactive tab when practical and prefer a pinned match.", {}, readOnly),
  tool("active_tab", "Return compact metadata for the active browser tab. Skip this when snapshot is needed because snapshot already includes it.", {}, readOnly),
  tool("new_tab", "Open an ordinary agent-owned browser tab through the Chromium extension, including in Arc. Use list_tabs when looking for a reusable tab. Opens in the background unless the user explicitly requests active=true.", {
    url: stringProperty("URL to open. Omit for a blank tab."),
    active: booleanProperty("Whether the new tab becomes active. Defaults to false.")
  }, browserMutation),
  tool("close_tab", "Close a tab opened by this MCP session. Existing user tabs require force=true and an explicit user request.", {
    tabId: tabProperty(),
    force: booleanProperty("Allow closing a tab not opened by this MCP session. Use only when the user explicitly requested that exact tab be closed.")
  }, consequential, ["tabId"]),
  tool("close_agent_tabs", "Close all tabs opened by this MCP session. Use at task end to remove agent-created tabs that are no longer needed; user-existing tabs are never touched.", {}, consequential),
  tool("navigate", "Navigate a browser tab to a URL.", {
    url: stringProperty("Destination URL."),
    tabId: tabProperty()
  }, browserMutation, ["url"]),
  tool("back", "Navigate a browser tab backward in history.", {
    tabId: tabProperty()
  }, browserMutation),
  tool("forward", "Navigate a browser tab forward in history.", {
    tabId: tabProperty()
  }, browserMutation),
  tool("reload", "Reload a browser tab.", {
    tabId: tabProperty()
  }, browserMutation),
  tool("snapshot", "Primary fast page inspection. Includes accessible nested frames, frame metadata, text, headings, and opaque temporary refs; no status or active_tab call is needed first.", {
    tabId: tabProperty(),
    maxElements: integerProperty("Maximum interactive elements to return.", 1, 500),
    maxTextChars: integerProperty("Maximum visible-text characters to return.", 0, 20000),
    includeRects: booleanProperty("Include element coordinates. Defaults to false to keep responses small.")
  }, readOnly),
  tool("scroll", "Scroll the page to render virtualized or lazy-loaded content. Scrolls down 700 pixels by default, or brings a snapshot ref into view.", {
    tabId: tabProperty(),
    ref: stringProperty("Optional element ref to bring into view before applying offsets."),
    deltaX: integerProperty("Horizontal scroll offset in pixels. Defaults to 0.", -10000, 10000),
    deltaY: integerProperty("Vertical scroll offset in pixels. Defaults to 700.", -10000, 10000),
    ...postActionProperties()
  }, browserMutation),
  tool("click", "Click an element ref from the latest snapshot. Inspect the target before clicks that can submit or trigger an external action.", {
    ref: stringProperty("Opaque element ref from the latest snapshot."),
    tabId: tabProperty(),
    ...postActionProperties()
  }, browserMutation, ["ref"]),
  tool("fill", "Set an input, textarea, select, or contenteditable value and dispatch input/change events.", {
    ref: stringProperty("Element ref from snapshot."),
    value: stringProperty("Value to enter."),
    tabId: tabProperty(),
    ...postActionProperties()
  }, browserMutation, ["ref", "value"]),
  tool("select", "Select an option by value in a select element.", {
    ref: stringProperty("Element ref from snapshot."),
    value: stringProperty("Option value."),
    tabId: tabProperty(),
    ...postActionProperties()
  }, browserMutation, ["ref", "value"]),
  tool("evaluate", "Execute user-supplied JavaScript in the page. This is powerful and may mutate the page or trigger network actions.", {
    code: stringProperty("JavaScript expression or program."),
    tabId: tabProperty(),
    world: {
      type: "string",
      enum: ["USER_SCRIPT", "MAIN"],
      description: "Execution world. Defaults to USER_SCRIPT."
    }
  }, consequential, ["code"]),
  tool("managed_script_list", "List Bridge-managed persistent scripts without returning their JavaScript source.", {}, readOnly),
  tool("managed_script_get", "Get one Bridge-managed persistent script, including its JavaScript source.", {
    id: managedScriptIdProperty()
  }, readOnly, ["id"]),
  tool("managed_script_upsert", "Create or idempotently update a persistent Bridge-managed script. Only explicit http/https match patterns are accepted.", {
    id: managedScriptIdProperty(),
    name: { type: "string", minLength: 1, maxLength: 128, description: "Human-readable script name." },
    matches: {
      type: "array",
      minItems: 1,
      maxItems: 100,
      uniqueItems: true,
      items: { type: "string", minLength: 1, maxLength: 2048 },
      description: "Explicit http:// or https:// match patterns. <all_urls> and privileged schemes are rejected."
    },
    js: {
      type: "string",
      minLength: 1,
      maxLength: 262144,
      description: "Persistent JavaScript source, limited to 256 KiB."
    },
    enabled: booleanProperty("Whether the script should be registered and active."),
    runAt: {
      type: "string",
      enum: ["document_start", "document_end", "document_idle"],
      description: "When Chromium injects the script."
    },
    world: {
      type: "string",
      enum: ["USER_SCRIPT", "MAIN"],
      description: "Execution world. Prefer USER_SCRIPT unless page-JavaScript access is required."
    }
  }, managedMutation, ["id", "name", "matches", "js", "enabled", "runAt", "world"]),
  tool("managed_script_enable", "Enable or disable a stored Bridge-managed script without deleting its canonical record.", {
    id: managedScriptIdProperty(),
    enabled: booleanProperty("True registers the script; false unregisters it while retaining its stored record.")
  }, managedMutation, ["id", "enabled"]),
  tool("managed_script_remove", "Permanently remove a Bridge-managed script from registration and local extension storage.", {
    id: managedScriptIdProperty()
  }, managedRemoval, ["id"]),
  tool("wait_for", "Wait until text, a CSS selector, or a snapshot ref is visible or hidden.", {
    text: stringProperty("Text to find in visible page text."),
    selector: stringProperty("CSS selector to inspect."),
    ref: stringProperty("Element ref from the latest snapshot."),
    state: {
      type: "string",
      enum: ["visible", "hidden"],
      description: "Target state. Defaults to visible."
    },
    timeoutMs: integerProperty("Timeout in milliseconds.", 100, 30000),
    tabId: tabProperty(),
    snapshotAfter: booleanProperty("Return a fresh compact snapshot with the match, avoiding another tool call."),
    maxElements: integerProperty("Maximum elements in the returned snapshot.", 1, 500),
    maxTextChars: integerProperty("Maximum text characters in the returned snapshot.", 0, 20000)
  }, readOnly),
  tool("browser_flow", "Run an ordered sequence of routine page actions in one MCP call, avoiding a model round-trip between every fill, click, wait, navigation, and snapshot. Use only when intermediate steps require no new judgment or confirmation.", {
    tabId: tabProperty(),
    actions: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      description: "Ordered routine actions. Refs come from the latest snapshot for this tab.",
      items: flowActionSchema()
    }
  }, browserMutation, ["actions"]),
  tool("screenshot", "Capture the currently visible viewport of the active browser tab.", {
    tabId: tabProperty(),
    format: {
      type: "string",
      enum: ["png", "jpeg"],
      description: "Image format. Defaults to jpeg for speed; request png only for pixel-exact inspection."
    },
    quality: integerProperty("JPEG quality. Defaults to 70.", 0, 100),
    maxWidth: integerProperty("Downscale images wider than this many physical pixels. Defaults to 1600.", 320, 4000)
  }, readOnly),
  tool("cookies", "Read matching cookies. Values are redacted unless includeSecrets is explicitly true.", {
    url: stringProperty("Filter by URL."),
    domain: stringProperty("Filter by cookie domain."),
    name: stringProperty("Filter by cookie name."),
    includeSecrets: booleanProperty("Return raw cookie values. This exposes session credentials.")
  }, {
    readOnlyHint: true,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true
  }),
  tool("capture_start", "Start filtered network capture. Secret headers and sensitive body fields are redacted unless includeSecrets is explicitly true.", {
    urlPattern: stringProperty("URL substring filter."),
    allUrls: booleanProperty("Capture every URL. Use only when the user explicitly requested unfiltered capture."),
    captureRequestBody: booleanProperty("Capture request bodies."),
    includeSecrets: booleanProperty("Capture raw cookies, authorization headers, and bodies. This stores credentials locally.")
  }, consequential),
  tool("capture_stop", "Stop network capture and detach all debugger sessions owned by the bridge.", {}, browserMutation),
  tool("capture_status", "Return current network-capture state.", {}, readOnly),
  tool("events", "List recently captured bridge and network events.", {
    limit: integerProperty("Maximum events to return.", 1, 1000)
  }, readOnly),
  tool("render_curl", "Render captured requests as a Bash script containing curl commands. Redacted secrets become environment variables.", {}, readOnly),
  tool("purge_captures", "Delete all locally stored capture sessions and clear the active capture log.", {}, consequential)
];

let inputBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  inputBuffer += chunk;
  if (Buffer.byteLength(inputBuffer, "utf8") > 8 * 1024 * 1024) {
    writeError(null, -32600, "MCP input buffer exceeded 8 MiB");
    process.exit(1);
  }
  let newline;
  while ((newline = inputBuffer.indexOf("\n")) >= 0) {
    const line = inputBuffer.slice(0, newline);
    inputBuffer = inputBuffer.slice(newline + 1);
    if (line.trim()) void handleLine(line);
  }
});
process.stdin.on("end", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));
process.on("SIGINT", () => void shutdown(0));

async function handleLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    writeError(null, -32700, "Invalid JSON");
    return;
  }

  const id = message.id;
  try {
    switch (message.method) {
      case "initialize":
        writeResult(id, {
          protocolVersion: message.params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: "Use Chromium Bridge for webpage interaction. For ordinary tab lookup, searches, and opening tabs in any browser including Arc, use the extension tools list_tabs, new_tab, and navigate. Call arc_list_spaces only for a task that needs Arc Spaces. Before opening a known site, reuse a matching inactive tab and prefer a pinned match. Keep the user's active tab unchanged, open new tabs in the background unless explicitly asked otherwise, reuse explicit tabIds, and close only agent-created tabs when done. Start inspection of the current page with snapshot. Reserve status for diagnostics and active_tab for metadata-only tasks."
        });
        return;
      case "notifications/initialized":
      case "notifications/cancelled":
        return;
      case "ping":
        writeResult(id, {});
        return;
      case "tools/list":
        writeResult(id, { tools });
        return;
      case "tools/call": {
        const result = await callTool(message.params?.name, message.params?.arguments || {});
        writeResult(id, result);
        return;
      }
      default:
        if (id != null) writeError(id, -32601, `Unknown method: ${message.method || "<missing>"}`);
    }
  } catch (error) {
    if (message.method === "tools/call") {
      writeResult(id, {
        content: [{ type: "text", text: friendlyError(error) }],
        isError: true
      });
    } else {
      writeError(id, -32603, friendlyError(error));
    }
  }
}

async function callTool(name, args) {
  switch (name) {
    case "status":
      return textResult(await request("host.status"));
    case "reload_extension":
      return textResult(await extension("runtime.reload"));
    case "providers":
      return textResult(await request("providers.list"));
    case "arc_list_spaces":
      return textResult(await request("arc.spaces.list"));
    case "arc_focus_space":
      return textResult(await request("arc.space.focus", {
        spaceId: requiredString(args.spaceId, "spaceId")
      }));
    case "list_tabs":
      return textResult((await extension("tabs.list")).map(tabSummary));
    case "active_tab":
      return textResult(tabSummary(await extension("tabs.active")));
    case "new_tab": {
      const tab = await extension("tabs.create", {
        ...(args.url ? { url: requiredString(args.url, "url") } : {}),
        active: args.active === true
      });
      if (Number.isInteger(tab?.id)) ownedTabIds.add(tab.id);
      return textResult({ ...tabSummary(tab), owned: true });
    }
    case "close_tab": {
      const tabId = await resolveTabId(args.tabId);
      if (!ownedTabIds.has(tabId) && args.force !== true) {
        throw new Error(
          `Refusing to close tab ${tabId} because this MCP session did not open it. ` +
          "Pass force=true only when the user explicitly asked to close that exact tab."
        );
      }
      refMaps.delete(tabId);
      const result = await extension("tab.close", { tabId });
      ownedTabIds.delete(tabId);
      return textResult(result);
    }
    case "close_agent_tabs":
      return textResult(await closeAgentTabs());
    case "navigate": {
      const tabId = await resolveTabId(args.tabId);
      refMaps.delete(tabId);
      const tab = await extension("tab.navigate", {
        tabId,
        url: requiredString(args.url, "url")
      });
      return textResult(tabSummary(tab));
    }
    case "back":
    case "forward":
    case "reload": {
      const tabId = await resolveTabId(args.tabId);
      refMaps.delete(tabId);
      return textResult(await extension(`tab.${name}`, { tabId }));
    }
    case "snapshot":
      return snapshotResult(await pageSnapshot(args));
    case "scroll":
      return interactionResult(await scrollPage(args));
    case "click":
      return interactionResult(await clickElement(args));
    case "fill":
      return interactionResult(await fillElement(args));
    case "select":
      return interactionResult(await selectElement(args));
    case "evaluate": {
      const tabId = await resolveTabId(args.tabId);
      return textResult(await executeScript(
        tabId,
        requiredString(args.code, "code"),
        args.world === "MAIN" ? "MAIN" : "USER_SCRIPT"
      ));
    }
    case "managed_script_list":
      return textResult(await request("managedScripts.list"));
    case "managed_script_get":
      return textResult(await request("managedScripts.get", {
        id: requiredString(args.id, "id")
      }));
    case "managed_script_upsert":
      return textResult(await request("managedScripts.upsert", {
        id: requiredString(args.id, "id"),
        name: requiredString(args.name, "name"),
        matches: args.matches,
        js: requiredString(args.js, "js"),
        enabled: requiredPresent(args.enabled, "enabled"),
        runAt: requiredString(args.runAt, "runAt"),
        world: requiredString(args.world, "world")
      }));
    case "managed_script_enable":
      return textResult(await request("managedScripts.enable", {
        id: requiredString(args.id, "id"),
        enabled: requiredPresent(args.enabled, "enabled")
      }));
    case "managed_script_remove":
      return textResult(await request("managedScripts.remove", {
        id: requiredString(args.id, "id")
      }));
    case "wait_for": {
      const result = await waitFor(args);
      return result.snapshot
        ? snapshotResult(result.snapshot, { wait: result.wait })
        : textResult(result.wait);
    }
    case "browser_flow":
      return textResult(await runBrowserFlow(args));
    case "screenshot":
      return screenshotResult(await extension("tab.screenshot", {
        tabId: await resolveTabId(args.tabId),
        format: args.format === "png" ? "png" : "jpeg",
        quality: boundedInteger(args.quality, 70, 0, 100),
        maxWidth: boundedInteger(args.maxWidth, 1600, 320, 4000)
      }));
    case "cookies":
      return textResult(await extension("cookies.getAll", {
        ...(args.url ? { url: String(args.url) } : {}),
        ...(args.domain ? { domain: String(args.domain) } : {}),
        ...(args.name ? { name: String(args.name) } : {}),
        includeSecrets: args.includeSecrets === true
      }));
    case "capture_start":
      return textResult(await extension("capture.start", {
        urlPattern: String(args.urlPattern || ""),
        allUrls: args.allUrls === true,
        captureRequestBody: args.captureRequestBody === true,
        includeSecrets: args.includeSecrets === true
      }));
    case "capture_stop":
      return textResult(await extension("capture.stop"));
    case "capture_status":
      return textResult(await extension("capture.status"));
    case "events":
      return textResult(await request("events.list", {
        limit: boundedInteger(args.limit, 100, 1, 1000)
      }));
    case "render_curl":
      return textResult(await request("curl.render"));
    case "purge_captures":
      return textResult(await request("captures.purge"));
    default:
      throw new Error(`Unknown tool: ${name || "<missing>"}`);
  }
}

async function pageSnapshot(args) {
  const tabId = await resolveTabId(args.tabId);
  const maxElements = boundedInteger(args.maxElements, 60, 1, 500);
  const maxTextChars = boundedInteger(args.maxTextChars, 3000, 0, 20000);
  const snapshotId = `s${++snapshotSequence}`;
  const results = await extension("script.execute", {
    tabId,
    code: snapshotSource(maxElements, maxTextChars, args.includeRects === true, snapshotId),
    world: "USER_SCRIPT",
    allFrames: true,
    frameResults: true
  });
  if (!Array.isArray(results) || !results.length) throw new Error("Snapshot returned no accessible frames; check website permissions");
  const refs = new Map();
  const frames = [];
  for (const { frameId, documentId, result, error } of results) {
    if (!Number.isInteger(frameId) || !documentId) throw new Error("Frame metadata is missing; update the Chromium Bridge extension");
    if (error || !result) {
      frames.push({ frameId, documentId, error: "Frame unavailable; check website permissions and take a new snapshot" });
      continue;
    }
    for (const element of result.elements || []) {
      const localRef = element.ref;
      element.ref = `${snapshotId}f${frameId}${localRef}`;
      element.frameId = frameId;
      refs.set(element.ref, { tabId, frameId, documentId, snapshotId, localRef });
      delete element.selector;
    }
    frames.push({ ...redactSnapshot(result), frameId, documentId });
  }
  refMaps.set(tabId, refs);
  const main = frames.find(frame => frame.frameId === 0 && !frame.error);
  const accessibleFrames = frames.filter(frame => !frame.error);
  if (!accessibleFrames.length) throw new Error("Snapshot returned no accessible frames; check website permissions");
  const embeddedCount = accessibleFrames.reduce((count, frame) => count + frame.embeds.length, 0);
  return {
    tabId,
    ...main,
    frames,
    elements: frames.flatMap(frame => frame.elements || []),
    ...(!main || frames.some(frame => frame.error) || embeddedCount + 1 > accessibleFrames.length ? {
      warning: "Snapshot is partial. Embedded frames are unavailable or omitted by Chrome: website permission may be missing, the frame may be restricted or removed. Check embeddedFrame URLs and website access before acting."
    } : {})
  };
}

async function closeAgentTabs() {
  const tabIds = Array.from(ownedTabIds);
  const closed = [];
  const failed = [];
  await Promise.all(tabIds.map(async tabId => {
    try {
      await extension("tab.close", { tabId });
      closed.push(tabId);
    } catch (error) {
      failed.push({ tabId, error: String(error?.message || error) });
    } finally {
      ownedTabIds.delete(tabId);
      refMaps.delete(tabId);
    }
  }));
  closed.sort((a, b) => a - b);
  failed.sort((a, b) => a.tabId - b.tabId);
  return { closed, failed };
}

let shuttingDown = false;

async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.race([closeAgentTabs(), delay(2000)]).catch(() => {});
  controlClient.close();
  process.exit(code);
}

async function clickElement(args) {
  const tabId = await resolveTabId(args.tabId);
  const ref = resolveRef(tabId, args.ref);
  const action = await executeRef(ref, `(() => {
    const element = ${refElementSource(ref)};
    element.scrollIntoView({ block: "center", inline: "center" });
    element.click();
    return { clicked: true, tag: element.tagName.toLowerCase() };
  })()`);
  return finishInteraction(tabId, action, args);
}

async function scrollPage(args) {
  const tabId = await resolveTabId(args.tabId);
  const ref = args.ref ? resolveRef(tabId, args.ref) : null;
  const deltaX = boundedInteger(args.deltaX, 0, -10000, 10000);
  const deltaY = boundedInteger(args.deltaY, ref ? 0 : 700, -10000, 10000);
  const code = `(() => {
    const element = ${ref ? refElementSource(ref) : "null"};
    element?.scrollIntoView({ block: "center", inline: "center" });
    window.scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: "instant" });
    return { scrolled: true, target: ${JSON.stringify(args.ref || "window")}, x: window.scrollX, y: window.scrollY };
  })()`;
  const action = ref ? await executeRef(ref, code) : await executeScript(tabId, code);
  return finishInteraction(tabId, action, args);
}

async function fillElement(args) {
  const tabId = await resolveTabId(args.tabId);
  const ref = resolveRef(tabId, args.ref);
  const value = requiredPresent(args.value, "value");
  if (String(value)) enteredValues.add(String(value));
  const action = await executeRef(ref, `(() => {
    const element = ${refElementSource(ref)};
    const value = ${JSON.stringify(String(value))};
    globalThis[${JSON.stringify(refStoreKey)}].enteredValues.add(value);
    element.scrollIntoView({ block: "center", inline: "center" });
    element.focus();
    if (element.isContentEditable) {
      element.textContent = value;
    } else if ("value" in element) {
      const prototype = element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : element instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      if (setter) setter.call(element, value);
      else element.value = value;
    } else {
      throw new Error("Element cannot be filled");
    }
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    return { filled: true, tag: element.tagName.toLowerCase() };
  })()`);
  return finishInteraction(tabId, action, args);
}

async function selectElement(args) {
  const tabId = await resolveTabId(args.tabId);
  const ref = resolveRef(tabId, args.ref);
  const value = requiredPresent(args.value, "value");
  if (String(value)) enteredValues.add(String(value));
  const action = await executeRef(ref, `(() => {
    const element = ${refElementSource(ref)};
    if (!(element instanceof HTMLSelectElement)) throw new Error("Element is not a select");
    const value = ${JSON.stringify(String(value))};
    globalThis[${JSON.stringify(refStoreKey)}].enteredValues.add(value);
    element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    return { selected: true, tag: element.tagName.toLowerCase() };
  })()`);
  return finishInteraction(tabId, action, args);
}

async function waitFor(args) {
  const tabId = await resolveTabId(args.tabId);
  const text = args.text == null ? "" : String(args.text);
  const ref = args.ref ? resolveRef(tabId, args.ref) : null;
  const selector = String(args.selector || "");
  if (!text && !selector && !ref) throw new Error("wait_for requires text, selector, or ref");
  const state = args.state === "hidden" ? "hidden" : "visible";
  const timeoutMs = boundedInteger(args.timeoutMs, 10000, 100, 30000);
  const startedAt = Date.now();
  let wait;
  while (Date.now() - startedAt < timeoutMs) {
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    try {
      const code = waitForSource({ selector, text, state, timeoutMs: Math.min(2000, remainingMs), ref });
      wait = ref ? await executeRef(ref, code) : await executeScript(tabId, code);
      if (wait?.matched) break;
    } catch (error) {
      if (ref || !isTransientFrameError(error)) throw error;
    }
    if (Date.now() - startedAt < timeoutMs) await delay(50);
  }
  if (!wait?.matched) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${state}`);
  wait.elapsedMs = Date.now() - startedAt;
  if (args.snapshotAfter !== true) return { wait };
  return {
    wait,
    snapshot: await pageSnapshotWithRetry({
      tabId,
      maxElements: args.maxElements,
      maxTextChars: args.maxTextChars
    })
  };
}

async function finishInteraction(tabId, action, args) {
  if (args.snapshotAfter !== true) return { tabId, action };
  const settleMs = boundedInteger(args.settleMs, 150, 0, 5000);
  if (settleMs) await delay(settleMs);
  return {
    action,
    snapshot: await pageSnapshotWithRetry({
      tabId,
      maxElements: args.maxElements,
      maxTextChars: args.maxTextChars
    })
  };
}

async function runBrowserFlow(args) {
  const actions = Array.isArray(args.actions) ? args.actions : [];
  if (!actions.length || actions.length > 20) {
    throw new Error("browser_flow requires between 1 and 20 actions");
  }
  const tabId = await resolveTabId(args.tabId);
  const steps = [];
  for (let index = 0; index < actions.length; index += 1) {
    const step = actions[index] || {};
    const action = requiredString(step.action, `actions[${index}].action`);
    try {
      let result;
      switch (action) {
        case "snapshot":
          result = await pageSnapshot({ ...step, tabId });
          break;
        case "scroll":
          result = await scrollPage({ ...step, tabId });
          break;
        case "click":
          result = await clickElement({ ...step, tabId });
          break;
        case "fill":
          result = await fillElement({ ...step, tabId });
          break;
        case "select":
          result = await selectElement({ ...step, tabId });
          break;
        case "wait_for":
          result = await waitFor({ ...step, tabId });
          break;
        case "navigate":
          refMaps.delete(tabId);
          result = tabSummary(await extension("tab.navigate", {
            tabId,
            url: requiredString(step.url, `actions[${index}].url`)
          }));
          break;
        case "back":
        case "forward":
        case "reload":
          refMaps.delete(tabId);
          result = await extension(`tab.${action}`, { tabId });
          break;
        default:
          throw new Error(`Unsupported browser_flow action: ${action}`);
      }
      steps.push({ index, action, result });
    } catch (error) {
      return {
        tabId,
        completed: false,
        failedAt: index,
        error: friendlyError(error),
        steps
      };
    }
  }
  return { tabId, completed: true, steps };
}

async function pageSnapshotWithRetry(args, timeoutMs = 2000) {
  const startedAt = Date.now();
  let lastError;
  do {
    try {
      return await pageSnapshot(args);
    } catch (error) {
      if (!isTransientFrameError(error)) throw error;
      lastError = error;
      await delay(100);
    }
  } while (Date.now() - startedAt < timeoutMs);
  throw lastError;
}

function isTransientFrameError(error) {
  return /frame .*removed|context .*destroyed|no frame|frame result|cannot access contents/i.test(
    String(error?.message || error)
  );
}

// Keep node identity in USER_SCRIPT: a selector must never resolve to a replacement node.
function refElementSource(ref) {
  return `(() => {
    const store = globalThis[${JSON.stringify(refStoreKey)}];
    const element = store?.snapshotId === ${JSON.stringify(ref.snapshotId)}
      ? store.elements.get(${JSON.stringify(ref.localRef)}) : null;
    if (!element?.isConnected || element.ownerDocument !== document) {
      throw new Error("Stale ref; take a new snapshot");
    }
    return element;
  })()`;
}
async function executeRef(ref, code) {
  let results;
  try {
    results = await extension("script.execute", {
      // Target the document before executing, so a reused frameId cannot receive the action.
      tabId: ref.tabId, documentIds: [ref.documentId], frameResults: true, world: "USER_SCRIPT",
      code: `(async () => {
        try { return await ${code}; } catch (error) {
          const safeErrors = ["Stale ref; take a new snapshot", "Element cannot be filled", "Element is not a select"];
          return { bridgeRefError: safeErrors.includes(error?.message) ? error.message : "Element action failed; take a new snapshot" };
        }
      })()`
    });
  } catch (error) {
    if (["ENOENT", "ECONNREFUSED"].includes(error?.code)) throw error;
    throw new Error(`Ref in tab ${ref.tabId}, frame ${ref.frameId} is stale or inaccessible; check website permissions and take a new snapshot`);
  }
  const result = Array.isArray(results)
    ? results.find(item => item.frameId === ref.frameId && item.documentId === ref.documentId) : null;
  if (!result || result.error) {
    throw new Error(`Ref in tab ${ref.tabId}, frame ${ref.frameId} is stale or inaccessible; check website permissions and take a new snapshot`);
  }
  if (result.result?.bridgeRefError) throw new Error(result.result.bridgeRefError);
  return result.result;
}
function redactEnteredText(value) {
  for (const entered of enteredValues) value = value.split(entered).join("<redacted>");
  return value;
}
function redactSnapshot(snapshot) {
  // Page handlers can echo a filled value into labels, body text, or URLs.
  return {
    ...snapshot,
    title: redactEnteredText(snapshot.title || ""),
    url: redactEnteredText(snapshot.url || ""),
    text: redactEnteredText(snapshot.text || ""),
    headings: (snapshot.headings || []).map(item => ({ ...item, text: redactEnteredText(item.text) })),
    embeds: (snapshot.embeds || []).map(item => ({ ...item, url: redactEnteredText(item.url) })),
    elements: (snapshot.elements || []).map(item => ({ ...item, name: redactEnteredText(item.name || ""), value: item.value ? "<redacted>" : "" }))
  };
}
async function executeScript(tabId, code, world = "USER_SCRIPT") {
  const results = await extension("script.execute", { tabId, code, world });
  if (!Array.isArray(results) || !results.length) throw new Error("Script returned no frame result");
  const first = results[0];
  if (first && typeof first === "object" && "error" in first) throw new Error(first.error);
  return first;
}

async function resolveTabId(value) {
  if (value != null && value !== "active") {
    const number = Number(value);
    if (!Number.isInteger(number) || number < 0) throw new Error(`Invalid tabId: ${value}`);
    return number;
  }
  const tab = await extension("tabs.active");
  if (!Number.isInteger(tab?.id)) throw new Error("The connected browser has no active tab");
  return tab.id;
}

function resolveRef(tabId, value) {
  const ref = requiredString(value, "ref");
  const target = refMaps.get(tabId)?.get(ref);
  if (!target) throw new Error(`Unknown or stale ref ${ref} for tab ${tabId}; take a new snapshot`);
  return target;
}

function request(method, params = {}, timeoutMs = 30000) {
  return controlClient.request(method, params, timeoutMs);
}

function extension(command, params = {}) {
  return request("extension.command", { command, params });
}

class ControlClient {
  constructor(controlEndpoint) {
    this.endpoint = controlEndpoint;
    this.socket = null;
    this.connecting = null;
    this.buffer = "";
    this.sequence = 0;
    this.pending = new Map();
  }

  request(method, params, timeoutMs) {
    const id = `${process.pid}-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ensureConnected()
        .then(socket => socket.write(`${JSON.stringify({ id, method, params })}\n`))
        .catch(error => this.settle(id, error));
    });
  }

  ensureConnected() {
    if (this.socket && !this.socket.destroyed) return Promise.resolve(this.socket);
    if (this.connecting) return this.connecting;

    this.connecting = connectControl(this.endpoint).then(socket => {
      this.socket = socket;
      this.connecting = null;
      socket.on("data", chunk => this.handleData(chunk));
      socket.once("error", error => this.handleDisconnect(socket, error));
      socket.once("close", () => this.handleDisconnect(socket, new Error("Chromium Bridge control socket closed")));
      return socket;
    }, error => {
      this.connecting = null;
      throw error;
    });
    return this.connecting;
  }

  handleData(chunk) {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer, "utf8") > 96 * 1024 * 1024) {
      this.handleDisconnect(this.socket, new Error("Chromium Bridge control response exceeded 96 MiB"));
      this.socket?.destroy();
      return;
    }
    let newline;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let response;
      try {
        response = JSON.parse(line);
      } catch (error) {
        this.handleDisconnect(this.socket, error);
        this.socket?.destroy();
        return;
      }
      this.settle(
        response.id,
        response.ok ? null : new Error(response.error || "Control request failed"),
        response.result
      );
    }
  }

  settle(id, error, result) {
    const item = this.pending.get(id);
    if (!item) return;
    this.pending.delete(id);
    clearTimeout(item.timer);
    if (error) item.reject(error);
    else item.resolve(result);
  }

  handleDisconnect(socket, error) {
    if (socket !== this.socket && this.socket) return;
    if (socket === this.socket) this.socket = null;
    this.buffer = "";
    for (const id of this.pending.keys()) this.settle(id, error);
  }

  close() {
    this.socket?.destroy();
    this.socket = null;
  }
}

controlClient = new ControlClient(endpoint);

function snapshotSource(maxElements, maxTextChars, includeRects, snapshotId) {
  return `(() => {
    const maxElements = ${maxElements};
    const maxTextChars = ${maxTextChars};
    const includeRects = ${includeRects};
    const previous = globalThis[${JSON.stringify(refStoreKey)}];
    const store = { snapshotId: ${JSON.stringify(snapshotId)}, elements: new Map(), enteredValues: previous?.enteredValues || new Set() };
    globalThis[${JSON.stringify(refStoreKey)}] = store;
    const redact = value => {
      value = String(value || "");
      for (const entered of store.enteredValues) {
        if (entered) value = value.split(entered).join("<redacted>");
      }
      return value;
    };
    const rects = new WeakMap();
    const rectFor = element => {
      let rect = rects.get(element);
      if (!rect) {
        rect = element.getBoundingClientRect();
        rects.set(element, rect);
      }
      return rect;
    };
    const visible = element => {
      const style = getComputedStyle(element);
      const rect = rectFor(element);
      return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
    };
    const compact = value => redact(value).replace(/\\s+/g, " ").trim();
    const accessibleName = element => {
      const labelledBy = compact(element.getAttribute("aria-labelledby"))
        .split(" ")
        .filter(Boolean)
        .map(id => compact(document.getElementById(id)?.innerText))
        .filter(Boolean)
        .join(" ");
      const label = element.labels ? Array.from(element.labels).map(item => compact(item.innerText)).join(" ") : "";
      return compact(
        element.getAttribute("aria-label") ||
        labelledBy ||
        label ||
        element.alt ||
        element.title ||
        element.placeholder ||
        element.innerText ||
        element.textContent
      ).slice(0, 300);
    };
    const roleFor = element => element.getAttribute("role") || ({
      A: "link",
      BUTTON: "button",
      SELECT: "combobox",
      TEXTAREA: "textbox"
    }[element.tagName] || (element.tagName === "INPUT" ? (element.type || "textbox") : ""));
    const candidates = [];
    for (const element of document.querySelectorAll(
      "a[href],button,input:not([type=hidden]),textarea,select,[contenteditable=true],[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[tabindex]:not([tabindex='-1'])"
    )) {
      if (visible(element)) candidates.push(element);
      if (candidates.length >= maxElements) break;
    }
    const elements = candidates.map((element, index) => {
      const type = compact(element.type);
      const rawValue = "value" in element ? compact(element.value) : "";
      const value = rawValue ? "<redacted>" : "";
      const ref = "e" + (index + 1);
      store.elements.set(ref, element);
      const rect = rectFor(element);
      return {
        ref,
        tag: element.tagName.toLowerCase(),
        role: roleFor(element),
        type,
        name: accessibleName(element),
        value,
        checked: "checked" in element ? Boolean(element.checked) : undefined,
        disabled: "disabled" in element ? Boolean(element.disabled) : undefined,
        ...(includeRects ? {
          rect: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height)
          }
        } : {})
      };
    });
    const headings = [];
    for (const element of document.querySelectorAll("h1,h2,h3,[role=heading]")) {
      if (!visible(element)) continue;
      const heading = {
        level: Number(element.getAttribute("aria-level")) || Number(element.tagName.slice(1)) || null,
        text: compact(element.innerText || element.textContent).slice(0, 500)
      };
      if (heading.text) headings.push(heading);
      if (headings.length >= 40) break;
    }
    return {
      title: redact(document.title),
      url: redact(location.href),
      readyState: document.readyState,
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
      text: compact(document.body?.innerText || "").slice(0, maxTextChars),
      headings,
      elements,
      embeds: Array.from(document.querySelectorAll("iframe,frame"), frame => ({ url: frame.src || "about:blank" }))
    };
  })()`;
}

function waitForSource({ selector, text, state, timeoutMs, ref }) {
  return `(() => new Promise((resolve, reject) => {
    const selector = ${JSON.stringify(selector)};
    const refElement = ${ref ? refElementSource(ref) : "null"};
    const expectedText = ${JSON.stringify(text)};
    const targetState = ${JSON.stringify(state)};
    const timeoutMs = ${timeoutMs};
    const startedAt = Date.now();
    let interval;
    let observer;
    const visible = element => {
      if (!element) return false;
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
    };
    const matches = () => {
      const present = refElement ? visible(${ref ? refElementSource(ref) : "null"}) : selector
        ? visible(document.querySelector(selector))
        : (document.body?.innerText || "").includes(expectedText);
      return targetState === "visible" ? present : !present;
    };
    const finish = matched => {
      clearInterval(interval);
      observer?.disconnect();
      resolve({ matched, state: targetState, elapsedMs: Date.now() - startedAt });
    };
    const check = () => {
      try {
        if (matches()) finish(true);
        else if (Date.now() - startedAt >= timeoutMs) finish(false);
      } catch (error) {
        clearInterval(interval);
        observer?.disconnect();
        reject(error);
      }
    };
    observer = new MutationObserver(check);
    observer.observe(document.documentElement, {
      attributes: true,
      childList: true,
      characterData: true,
      subtree: true
    });
    interval = setInterval(check, 100);
    check();
  }))()`;
}

function screenshotResult(result) {
  const match = /^data:(image\/(?:png|jpeg));base64,(.+)$/s.exec(result?.dataUrl || "");
  if (!match) throw new Error("The browser returned an invalid screenshot");
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ tabId: result.tabId, title: result.title, url: result.url })
      },
      {
        type: "image",
        mimeType: match[1],
        data: match[2]
      }
    ]
  };
}

function interactionResult(result) {
  return result.snapshot
    ? snapshotResult(result.snapshot, { action: result.action })
    : textResult({ tabId: result.tabId, ...result.action });
}

function snapshotResult(snapshot, metadata = {}) {
  const lines = [];
  for (const [key, value] of Object.entries(metadata)) {
    lines.push(`${key}: ${JSON.stringify(value)}`);
  }
  lines.push(`tabId: ${snapshot.tabId}`);
  lines.push(`title: ${JSON.stringify(snapshot.title || "")}`);
  lines.push(`url: ${JSON.stringify(snapshot.url || "")}`);
  lines.push(`state: ${snapshot.readyState || "unknown"}`);
  if (snapshot.viewport) {
    lines.push(`viewport: ${snapshot.viewport.width}x${snapshot.viewport.height}@${snapshot.viewport.devicePixelRatio || 1}`);
  }
  if (snapshot.text) lines.push(`text: ${JSON.stringify(snapshot.text)}`);
  if (snapshot.headings?.length) {
    lines.push("headings:");
    for (const heading of snapshot.headings) {
      lines.push(`  h${heading.level || "?"} ${JSON.stringify(heading.text)}`);
    }
  }
  if (snapshot.elements?.length) {
    lines.push("elements:");
    for (const element of snapshot.elements) lines.push(`  ${formatElement(element)}`);
  }
  if (snapshot.warning) lines.push(`warning: ${snapshot.warning}`);
  for (const frame of snapshot.frames || []) {
    lines.push(`frame: ${JSON.stringify({ frameId: frame.frameId, documentId: frame.documentId, url: frame.url, error: frame.error })}`);
    if (frame.frameId !== 0) {
      if (frame.text) lines.push(`  text: ${JSON.stringify(frame.text)}`);
      for (const heading of frame.headings || []) lines.push(`  h${heading.level || "?"} ${JSON.stringify(heading.text)}`);
    }
    for (const embed of frame.embeds || []) lines.push(`  embeddedFrame: ${JSON.stringify(embed.url)}`);
  }
  return { content: [{ type: "text", text: lines.join("\n") }] };
}

function formatElement(element) {
  const parts = [
    element.ref,
    `role=${element.role || "generic"}`,
    `tag=${element.tag || "unknown"}`
  ];
  if (element.name) parts.push(`name=${JSON.stringify(element.name)}`);
  if (element.frameId != null) parts.push(`frameId=${element.frameId}`);
  if (element.type) parts.push(`type=${JSON.stringify(element.type)}`);
  if (element.value) parts.push(`value=${JSON.stringify(element.value)}`);
  if (element.checked != null) parts.push(`checked=${element.checked}`);
  if (element.disabled) parts.push("disabled=true");
  if (element.rect) {
    parts.push(`rect=${element.rect.width}x${element.rect.height}@${element.rect.x},${element.rect.y}`);
  }
  return parts.join(" ");
}

function textResult(value) {
  return {
    content: [{
      type: "text",
      text: typeof value === "string" ? value : JSON.stringify(value)
    }]
  };
}

function tabSummary(tab) {
  if (!tab) return null;
  return {
    id: tab.id,
    windowId: tab.windowId,
    index: tab.index,
    active: Boolean(tab.active),
    pinned: Boolean(tab.pinned),
    audible: Boolean(tab.audible),
    status: tab.status || "",
    title: tab.title || "",
    url: tab.url || ""
  };
}

function tool(name, description, properties, annotations, required = []) {
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties,
      required,
      additionalProperties: false
    },
    annotations
  };
}

function stringProperty(description) {
  return { type: "string", description };
}

function managedScriptIdProperty() {
  return {
    type: "string",
    pattern: "^[a-z][a-z0-9._-]{0,63}$",
    description: "Bridge-local script id. Namespaced registration ids and ids from other script systems are rejected."
  };
}

function booleanProperty(description) {
  return { type: "boolean", description };
}

function postActionProperties() {
  return {
    snapshotAfter: booleanProperty("Return a fresh compact snapshot with the action result, avoiding another tool call."),
    settleMs: integerProperty("Delay before the optional snapshot. Defaults to 150 ms.", 0, 5000),
    maxElements: integerProperty("Maximum elements in the optional snapshot.", 1, 500),
    maxTextChars: integerProperty("Maximum text characters in the optional snapshot.", 0, 20000)
  };
}

function flowActionSchema() {
  return {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["snapshot", "scroll", "click", "fill", "select", "wait_for", "navigate", "back", "forward", "reload"]
      },
      ref: stringProperty("Element ref from the latest snapshot."),
      deltaX: integerProperty("Horizontal scroll offset in pixels.", -10000, 10000),
      deltaY: integerProperty("Vertical scroll offset in pixels.", -10000, 10000),
      value: stringProperty("Value for fill or select."),
      url: stringProperty("Destination URL for navigate."),
      text: stringProperty("Visible text for wait_for."),
      selector: stringProperty("CSS selector for wait_for."),
      state: {
        type: "string",
        enum: ["visible", "hidden"]
      },
      timeoutMs: integerProperty("Timeout for wait_for.", 100, 30000),
      snapshotAfter: booleanProperty("Include a snapshot after this action."),
      settleMs: integerProperty("Delay before an optional post-action snapshot.", 0, 5000),
      maxElements: integerProperty("Maximum elements in a snapshot.", 1, 500),
      maxTextChars: integerProperty("Maximum text characters in a snapshot.", 0, 20000),
      includeRects: booleanProperty("Include element coordinates in a snapshot.")
    },
    required: ["action"],
    additionalProperties: false
  };
}

function integerProperty(description, minimum, maximum) {
  return { type: "integer", minimum, maximum, description };
}

function tabProperty() {
  return {
    oneOf: [
      { type: "integer", minimum: 0 },
      { type: "string", enum: ["active"] }
    ],
    description: "Browser tab id. Defaults to the active tab."
  };
}

function boundedInteger(value, fallback, minimum, maximum) {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number)) throw new Error(`Expected an integer, got ${value}`);
  return Math.max(minimum, Math.min(maximum, number));
}

function requiredString(value, label) {
  const string = String(value ?? "");
  if (!string.trim()) throw new Error(`Missing ${label}`);
  return string;
}

function requiredPresent(value, label) {
  if (value == null) throw new Error(`Missing ${label}`);
  return value;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function friendlyError(error) {
  if (["ENOENT", "ECONNREFUSED"].includes(error?.code)) {
    return `Chromium Bridge is unavailable at ${socketPath}. Start your browser and reload the Chromium Bridge extension.`;
  }
  return redactEnteredText(String(error?.message || error));
}

function writeResult(id, result) {
  if (id == null) return;
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function writeError(id, code, message) {
  process.stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: { code, message }
  })}\n`);
}
