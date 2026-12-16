// Call at document_start in MAIN, then mount the returned button with the autoplay controls.
function create2048AnimationButton() {
  const button = document.createElement("button");
  button.type = "button";
  button.disabled = true;
  button.textContent = "Animation: N/A";
  button.title = "Waiting for the game renderer";

  // This function runs inside the game's module worker, before its first init message.
  function connectRenderer(exports) {
    const renderer = Object.values(exports).find(value => value?.prototype?.setStageOriginToCenter);
    if (!renderer?.prototype.init) return;
    // The blob URL is unique to this worker. Keep controls off the game's message bus.
    const channel = new BroadcastChannel(self.location.href);
    let enabled = true;
    const { init } = renderer.prototype;
    renderer.prototype.init = async function (...args) {
      const result = await init.apply(this, args);
      const tiles = this.tiles?.tileMap;
      const ticker = this.app?.ticker;
      if (!tiles?.build || !tiles.flushStragglers || !ticker?.update) return result;

      // Instant moves request a render per tile. Draw after the whole move has settled.
      const update = ticker.update.bind(ticker);
      const draw = () => {
        if (!this.destroyed && !ticker.started) update();
      };
      ticker.update = (...args) => {
        if (enabled || ticker.started) return update(...args);
        requestAnimationFrame(draw);
      };

      const { build } = tiles;
      tiles.build = function (...args) {
        const tile = build.apply(this, args);
        for (const method of ["move", "spawn", "unspawn"]) {
          const original = tile[method];
          tile[method] = function (...args) {
            // The last argument selects the mode. Instant (0) avoids springs and merge delays.
            if (!enabled) args[args.length - 1] = 0;
            return original.apply(this, args);
          };
        }
        return tile;
      };
      channel.onmessage = ({ data }) => {
        if (data !== "toggle") return;
        enabled = !enabled;
        if (!enabled) {
          for (const tile of tiles.values()) tile.endAllAnimations();
          tiles.flushStragglers(tile => tile.endAllAnimations());
          requestAnimationFrame(draw);
        }
        channel.postMessage(enabled);
      };
      channel.postMessage(enabled);
      return result;
    };
  }

  const NativeWorker = window.Worker;
  if (!NativeWorker) return button;
  window.Worker = class GameWorker extends NativeWorker {
    constructor(url, options) {
      const entry = new URL(url, document.baseURI);
      if (options?.type !== "module" || entry.origin !== location.origin ||
          !/^\/assets\/worker-[\w-]+\.js$/.test(entry.pathname)) {
        super(url, options);
        return;
      }
      const broker = Array.from(document.querySelectorAll('link[rel="modulepreload"]'), link => link.href)
        .find(href => href.startsWith(location.origin + "/assets/MessageBroker-"));
      if (!broker) {
        super(url, options);
        return;
      }
      if (window.Worker === GameWorker) window.Worker = NativeWorker;

      // A blob worker has no base path for the root-relative tile font. Resolve it
      // during startup, keeping imports static so the first game message isn't lost.
      const fonts = `export const NativeFont = self.FontFace;
        self.FontFace = class extends NativeFont {
          constructor(name, src, options) {
            if (typeof src === "string" && src.startsWith("url(/")) {
              src = "url(" + self.origin + src.slice(4);
            }
            super(name, src, options);
          }
        };`;
      const source = `import { NativeFont } from "data:text/javascript,${encodeURIComponent(fonts)}";
        import * as broker from ${JSON.stringify(broker)};
        import ${JSON.stringify(entry.href)};
        self.FontFace = NativeFont;
        (${connectRenderer})(broker);`;
      const wrapper = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      try {
        super(wrapper, options);
      } catch {
        super(url, options);
        return;
      } finally {
        URL.revokeObjectURL(wrapper);
      }
      const channel = new BroadcastChannel(wrapper);
      button.onclick = () => {
        channel.postMessage("toggle");
        button.blur();
      };
      channel.onmessage = ({ data: enabled }) => {
        if (typeof enabled !== "boolean") return;
        button.disabled = false;
        button.setAttribute("aria-pressed", String(enabled));
        button.textContent = enabled ? "Animation: On" : "Animation: Off";
        button.title = enabled ? "Turn off tile animations" : "Turn on tile animations";
      };
    }
  };
  return button;
}
