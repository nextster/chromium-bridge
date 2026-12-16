import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

test("the 2048 button switches the worker's tile modes and restores the original arguments", async () => {
  const script = await readFile(new URL("../examples/2048-animations.js", import.meta.url), "utf8");
  const location = new URL("https://play2048.co/");
  class Worker {
    constructor(url) { this.url = url; }
  }
  const window = { Worker };
  const document = {
    baseURI: location.href,
    createElement: () => ({ blur() {}, setAttribute() {} }),
    querySelectorAll: () => [{ href: "https://play2048.co/assets/MessageBroker-test.js" }]
  };
  const channels = [];
  class BroadcastChannel {
    constructor(name) { this.name = name; channels.push(this); }
    postMessage(data) {
      channels.find(c => c !== this && c.name === this.name).onmessage({ data });
    }
  }
  const button = runInNewContext(script + "\ncreate2048AnimationButton()", {
    window, location, document, BroadcastChannel, URL: class extends URL {
      static createObjectURL(blob) { return blob; }
      static revokeObjectURL() {}
    }, Blob
  });
  const options = { type: "module" };
  const other = "https://example.org/assets/worker-test.js";
  assert.equal(new window.Worker(other, options).url, other);
  assert.equal(new window.Worker("/assets/worker-test.js").url, "/assets/worker-test.js");
  assert.equal(new window.Worker("/assets/other.js", options).url, "/assets/other.js");
  const { url } = new window.Worker("/assets/worker-newHash.js", options);
  assert.equal(window.Worker, Worker);
  const source = await url.text();
  assert.match(source, /https:\/\/play2048.co\/assets\/worker-newHash\.js/);
  assert.equal(button.disabled, true);

  let renders = 0, finished = 0;
  const frames = [];
  const tiles = new Map();
  tiles.build = () => ({
    move: (...args) => args, spawn: (...args) => args, unspawn: mode => mode,
    endAllAnimations() { finished++; }
  });
  tiles.flushStragglers = () => {};
  class Renderer {
    setStageOriginToCenter() {}
    async init() {
      this.tiles = { tileMap: tiles };
      this.app = { ticker: { update() { renders++; } } };
    }
  }
  // Run the font prelude and worker bootstrap with local stand-ins for both game modules.
  class NativeFont {
    constructor(name, src) { this.src = src; }
  }
  const self = { location: { href: url }, origin: location.origin, FontFace: NativeFont };
  const [, fonts] = source.match(/data:text\/javascript,([^"]+)/);
  runInNewContext(decodeURIComponent(fonts).replace("export ", ""), { self });
  assert.equal(new self.FontFace("Rubik", "url(/test.woff2)").src, "url(https://play2048.co/test.woff2)");
  runInNewContext(source.replace(/^\s*import .*;$/gm, ""), {
    broker: { renamed: Renderer }, self, NativeFont, BroadcastChannel,
    requestAnimationFrame: fn => frames.push(fn)
  });
  assert.equal(self.FontFace, NativeFont);
  const renderer = new Renderer();
  await renderer.init();
  const tile = tiles.build();
  tiles.set(1, tile);
  assert.deepEqual(tile.move("right", 1), ["right", 1]);
  button.onclick();
  assert.equal(button.textContent, "Animation: Off");
  assert.equal(finished, 1);
  frames.shift()();
  assert.equal(renders, 1);
  assert.deepEqual(tile.move("left", 1), ["left", 0]);
  assert.deepEqual(tiles.build().spawn("here", 2), ["here", 0]);
  assert.equal(tile.unspawn(2), 0);
  renderer.app.ticker.update();
  assert.equal(renders, 1);
  frames.shift()();
  assert.equal(renders, 2);
  button.onclick();
  assert.equal(button.textContent, "Animation: On");
  assert.deepEqual(tile.spawn("there", 2), ["there", 2]);
  renderer.app.ticker.update();
  assert.equal(renders, 3);
});
