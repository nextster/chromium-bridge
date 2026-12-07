import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const AUTOMATION_TIMEOUT_MS = 8000;
const PERMISSION_TIMEOUT_MS = 25000;
const ARC_APPLICATION_PATHS = [
  "/Applications/Arc.app",
  path.join(os.homedir(), "Applications", "Arc.app")
];

export async function arcProviderInfo(options = {}) {
  const accessFn = options.accessFn || access;
  const platform = options.platform || process.platform;
  let applicationPath = null;
  for (const candidate of ARC_APPLICATION_PATHS) {
    try {
      await accessFn(candidate);
      applicationPath = candidate;
      break;
    } catch {}
  }
  return {
    id: "arc",
    name: "Arc",
    available: platform === "darwin" && Boolean(applicationPath),
    applicationPath,
    capabilities: ["spaces.list", "space.focus"]
  };
}

export async function listArcSpaces(options = {}) {
  return runArcScript("list", [], options);
}

export async function focusArcSpace(spaceId, options = {}) {
  const id = requiredString(spaceId, "spaceId");
  return runArcScript("focus", [id], options);
}

export async function requestArcAccess(options = {}) {
  return runArcScript("request-access", [], options);
}

async function runArcScript(operation, args, options) {
  const platform = options.platform || process.platform;
  if (platform !== "darwin") throw new Error("Arc Spaces are available only on macOS");
  const exec = options.execFile || execFileAsync;
  let stdout;
  try {
    ({ stdout } = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", ARC_SCRIPT, "--", operation, ...args], {
      timeout: operation === "request-access" ? PERMISSION_TIMEOUT_MS : AUTOMATION_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 8 * 1024 * 1024
    }));
  } catch (error) {
    if (error.killed && error.signal === "SIGKILL") return arcFailure(operation, "timeout");
    throw new Error(error.stderr?.trim() || "Arc automation could not run");
  }
  let result;
  try {
    result = JSON.parse(stdout);
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error();
  } catch {
    throw new Error("Arc returned an invalid Spaces response");
  }
  if (result.status && result.status !== "ok") return arcFailure(operation, result.status);
  return result;
}

function arcFailure(operation, status) {
  const messages = {
    not_running: "Arc is not running.",
    permission_required: "Arc automation requires macOS permission. To enable Spaces, the user can run chromium-bridge arc-request-access and confirm in their terminal.",
    permission_denied: "macOS denied Arc automation. If you need Spaces, review the host's Arc permission in System Settings > Privacy & Security > Automation.",
    timeout: "Arc automation timed out.",
    space_not_found: "Arc Space was not found."
  };
  return {
    status,
    message: messages[status],
    ...(status === "not_running" && operation === "list" ? { running: false, windows: [] } : {}),
    ...(operation === "focus" ? { focused: false } : {})
  };
}

function requiredString(value, label) {
  const result = String(value ?? "").trim();
  if (!result) throw new Error(`Missing ${label}`);
  return result;
}

const ARC_SCRIPT = String.raw`
ObjC.import("AppKit");
ObjC.import("CoreServices");

const Descriptor = $.NSAppleEventDescriptor;
const waitWithoutPrompt = 0x00020013; // kAEWaitReply | kAENeverInteract | kAEDoNotPromptForUserConsent
const statuses = { "-600": "not_running", "-609": "not_running", "-1712": "timeout",
  "-1743": "permission_denied", "-1744": "permission_required" };

function code(text) {
  return Array.from(text).reduce((value, character) => value * 256 + character.charCodeAt(0), 0);
}

function specifier(container, kind, form, key) {
  const descriptor = Descriptor.recordDescriptor;
  descriptor.setDescriptorForKeyword(Descriptor.descriptorWithTypeCode(code(kind)), code("want"));
  descriptor.setDescriptorForKeyword(Descriptor.descriptorWithEnumCode(code(form)), code("form"));
  descriptor.setDescriptorForKeyword(key, code("seld"));
  descriptor.setDescriptorForKeyword(container, code("from"));
  return descriptor.coerceToDescriptorType(code("obj "));
}

function property(container, name) {
  return specifier(container, "prop", "prop", Descriptor.descriptorWithTypeCode(code(name)));
}

function check(status) {
  if (status) {
    const error = new Error("Arc Apple Event failed (" + status + ")");
    error.code = status;
    throw error;
  }
}

function run(argv) {
  const [operation, targetId] = argv;
  const running = $.NSRunningApplication.runningApplicationsWithBundleIdentifier("company.thebrowser.Browser").firstObject;
  if (running.isNil()) return JSON.stringify({ status: "not_running" });
  const target = Descriptor.descriptorWithProcessIdentifier(running.processIdentifier);

  function send(eventClass, eventId, subject) {
    const event = Descriptor.appleEventWithEventClassEventIDTargetDescriptorReturnIDTransactionID(
      code(eventClass), code(eventId), target, -1, 0
    );
    event.setParamDescriptorForKeyword(subject, code("----"));
    const error = Ref();
    const reply = event.sendEventWithOptionsTimeoutError(waitWithoutPrompt, 4, error);
    if (error[0] && !error[0].isNil()) check(error[0].code);
    if (reply.isNil()) throw new Error("Arc Apple Event returned no reply");
    const failure = reply.paramDescriptorForKeyword(code("errn"));
    if (!failure.isNil()) check(failure.int32Value);
    return reply.paramDescriptorForKeyword(code("----"));
  }

  function elements(container, kind) {
    const ordinal = Descriptor.descriptorWithTypeCode(code("all ")).data;
    const all = Descriptor.descriptorWithDescriptorTypeData(code("abso"), ordinal);
    const result = send("core", "getd", specifier(container, kind, "indx", all));
    return Array.from({ length: result.isNil() ? 0 : result.numberOfItems }, (_, index) =>
      specifier(container, kind, "indx", Descriptor.descriptorWithInt32(index + 1)));
  }

  function field(container, name, fallback = "") {
    try {
      const result = send("core", "getd", property(container, name));
      return result.isNil() ? fallback : ObjC.unwrap(result.stringValue) ?? fallback;
    } catch (error) {
      if (error.code === -1728 || error.code === -1700) return fallback;
      throw error;
    }
  }

  try {
    if (operation === "request-access") {
      // Match the NSAppleEventDescriptor.aeDesc pointer type across JXA's framework imports.
      ObjC.bindFunction("AEDeterminePermissionToAutomateTarget", ["int", ["void *", "unsigned int", "unsigned int", "unsigned char"]]);
      check($.AEDeterminePermissionToAutomateTarget(target.aeDesc, code("****"), code("****"), 1));
      return JSON.stringify({ status: "ok" });
    }

    const windows = elements(Descriptor.nullDescriptor, "WiND");
    if (operation === "focus") {
      for (const window of windows) {
        for (const space of elements(window, "sPaC")) {
          if (field(space, "ID  ") !== targetId) continue;
          const title = field(space, "pnam");
          send("SpaF", "ocus", space);
          return JSON.stringify({ focused: true, spaceId: targetId, title });
        }
      }
      return JSON.stringify({ status: "space_not_found" });
    }

    return JSON.stringify({ running: true, windows: windows.map(window => ({
      id: field(window, "ID  ", null),
      name: field(window, "pnam"),
      activeSpaceId: field(property(window, "acSp"), "ID  ", null),
      spaces: elements(window, "sPaC").map(space => ({
        id: field(space, "ID  ", null),
        title: field(space, "pnam"),
        tabs: elements(space, "tAbB").map(tab => ({
          id: field(tab, "ID  ", null),
          title: field(tab, "pnam"),
          url: field(tab, "URL "),
          location: field(tab, "loca")
        }))
      }))
    })) });
  } catch (error) {
    if (!statuses[error.code]) throw error;
    return JSON.stringify({ status: statuses[error.code] });
  }
}
`;
