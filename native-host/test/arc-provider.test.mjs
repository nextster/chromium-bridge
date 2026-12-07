import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { arcProviderInfo, focusArcSpace, listArcSpaces, requestArcAccess } from "../src/arc-provider.mjs";

test("Arc provider advertises its Spaces capabilities when Arc is installed", async () => {
  const info = await arcProviderInfo({
    platform: "darwin",
    accessFn: async candidate => {
      if (candidate !== "/Applications/Arc.app") throw Object.assign(new Error("missing"), { code: "ENOENT" });
    }
  });
  assert.equal(info.id, "arc");
  assert.equal(info.available, true);
  assert.equal(info.applicationPath, "/Applications/Arc.app");
  assert.deepEqual(info.capabilities, ["spaces.list", "space.focus"]);
});

test("Arc provider parses read-only Space listings", async () => {
  const result = await listArcSpaces(mockMac({ send: (_event, subject) => {
    if (subject.seld?.type === "abso") return { numberOfItems: subject.want === "tAbB" ? 0 : 1 };
    return { stringValue: subject.seld === "ID  " ? "item-id" : "Work" };
  }}));
  assert.deepEqual(result, { running: true, windows: [{
    id: "item-id", name: "Work", activeSpaceId: "item-id",
    spaces: [{ id: "item-id", title: "Work", tabs: [] }]
  }] });
});

test("Arc focus uses the same no-prompt mode for lookup and focus", async () => {
  const events = [];
  const result = await focusArcSpace("space-2", mockMac({ send(event, subject) {
    events.push(event);
    if (event === "SpaFocus") {
      assert.equal(subject.want, "sPaC");
      return null;
    }
    if (subject.seld?.type === "abso") return { numberOfItems: 1 };
    return { stringValue: subject.seld === "ID  " ? "space-2" : "Personal" };
  } }));
  assert.equal(events.at(-1), "SpaFocus");
  assert.deepEqual(result, { focused: true, spaceId: "space-2", title: "Personal" });
});

test("Arc distinguishes closed, open and empty, and Apple Event failures", async () => {
  assert.equal((await listArcSpaces(mockMac({ running: false }))).status, "not_running");
  assert.deepEqual(await listArcSpaces(mockMac({ send: () => ({ numberOfItems: 0 }) })), {
    running: true, windows: []
  });
  for (const [code, status] of [[-1744, "permission_required"], [-1743, "permission_denied"], [-1712, "timeout"]]) {
    const mac = mockMac({ send: () => code });
    assert.equal((await listArcSpaces(mac)).status, status);
    assert.equal((await focusArcSpace("space-2", mac)).status, status);
  }
});

test("Arc reports permission loss during focus without retrying or prompting", async () => {
  const events = [];
  const result = await focusArcSpace("space-2", mockMac({ send(event, subject) {
    events.push(event);
    if (event === "SpaFocus") return -1744;
    if (subject.seld?.type === "abso") return { numberOfItems: 1 };
    return { stringValue: "space-2" };
  } }));
  assert.equal(result.status, "permission_required");
  assert.equal(result.focused, false);
  assert.equal(events.filter(event => event === "SpaFocus").length, 1);
});

test("Arc bounds a hung osascript process", async () => {
  const result = await listArcSpaces({
    platform: "darwin",
    execFile: async (file, _args, options) => {
      assert.equal(file, "/usr/bin/osascript");
      assert.equal(options.timeout, 8000);
      assert.equal(options.killSignal, "SIGKILL");
      throw Object.assign(new Error("killed"), { killed: true, signal: "SIGKILL" });
    }
  });
  assert.equal(result.status, "timeout");
});

test("Only explicit access requests can ask macOS, using the same target and script process", async () => {
  let asked = false;
  const result = await requestArcAccess(mockMac({ requestPermission(target, ask) {
    assert.equal(target, 42);
    assert.equal(ask, 1);
    asked = true;
    return 0;
  } }));
  assert.equal(asked, true);
  assert.deepEqual(result, { status: "ok" });
});

function mockMac({ running = true, send, requestPermission } = {}) {
  const decode = value => Buffer.from(value.toString(16), "hex").toString();
  const nil = { isNil: () => true };
  return {
    platform: "darwin",
    async execFile(_file, args) {
      const $ = {
        NSRunningApplication: { runningApplicationsWithBundleIdentifier: id => {
          assert.equal(id, "company.thebrowser.Browser");
          return { firstObject: { isNil: () => !running, processIdentifier: 42 } };
        } },
        NSAppleEventDescriptor: {
          nullDescriptor: null,
          descriptorWithProcessIdentifier: pid => ({ aeDesc: pid }),
          get recordDescriptor() {
            const fields = {};
            return {
              setDescriptorForKeyword: (value, keyword) => { fields[decode(keyword)] = value; },
              coerceToDescriptorType: () => fields
            };
          },
          descriptorWithTypeCode: value => decode(value) === "all " ? { data: "all " } : decode(value),
          descriptorWithEnumCode: decode,
          descriptorWithInt32: value => value,
          descriptorWithDescriptorTypeData: (type, data) => ({ type: decode(type), data }),
          appleEventWithEventClassEventIDTargetDescriptorReturnIDTransactionID(eventClass, eventId, target) {
            assert.equal(target.aeDesc, 42);
            let subject;
            return {
              setParamDescriptorForKeyword: value => { subject = value; },
              sendEventWithOptionsTimeoutError(mode) {
                assert.equal(mode, 0x00020013);
                const result = send(decode(eventClass) + decode(eventId), subject);
                return {
                  isNil: () => false,
                  paramDescriptorForKeyword: keyword => {
                    if (decode(keyword) === "errn") {
                      return typeof result === "number" ? { isNil: () => false, int32Value: result } : nil;
                    }
                    return result ? { ...result, isNil: () => false } : nil;
                  }
                };
              }
            };
          }
        },
        AEDeterminePermissionToAutomateTarget: (target, _eventClass, _eventId, ask) =>
          requestPermission(target, ask)
      };
      const argv = args.slice(5);
      const stdout = runInNewContext(args[3] + "\nrun(argv)", {
        $, argv, Ref: () => [], ObjC: { import() {}, bindFunction() {}, unwrap: value => value }
      });
      return { stdout };
    }
  };
}
