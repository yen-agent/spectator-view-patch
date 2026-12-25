import {
  createContext,
  destroyContext,
  domToCanvas,
  type Context,
} from "modern-screenshot";
import { DisplayEncoder } from "./display-encoder.js";

/** modern-screenshot reads its sandbox document's body synchronously
 *  while cloning, but a just-created srcdoc iframe can still have a
 *  null body, which makes the first capture throw. Create the sandbox
 *  up front, mirroring the library's own construction, and wait until
 *  it is safe to read. destroyContext removes it again. */
async function warmSandbox(context: Context<HTMLElement>) {
  if (!context.sandbox) {
    const sandbox = document.createElement("iframe");
    sandbox.width = "0";
    sandbox.height = "0";
    sandbox.style.visibility = "hidden";
    sandbox.style.position = "fixed";
    document.body.appendChild(sandbox);
    sandbox.srcdoc =
      '<!DOCTYPE html><meta charset="UTF-8"><title></title><body>';
    context.sandbox = sandbox;
  }
  // A fresh iframe starts on about:blank, which already has a body;
  // the srcdoc document replaces it asynchronously, and until its
  // parser reaches <body> the new document's body is null. Only the
  // srcdoc document itself, body included, is safe to read.
  const ready = () => {
    const doc = context.sandbox?.contentDocument;
    return !!doc?.body && doc.URL === "about:srcdoc";
  };
  const deadline = performance.now() + 1000;
  while (!ready() && performance.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
}

/** Sample rendered styles, focus, SVG, image assets and nested scroll offsets. */
export function domAdapter(
  root: HTMLElement,
  canvasLayer?: string,
  paintedAt?: (canvas: HTMLCanvasElement) => number | undefined,
  styleProperties?: string[],
) {
  // Explicit opt-in for one unobstructed canvas on black beside a static
  // HTML HUD. Never assume a random canvas is above all the other UI.
  let cached: HTMLCanvasElement | undefined;
  let lastLayer: HTMLCanvasElement | undefined;
  let lastPaint: number | undefined;
  let slice = 0;
  // A toolkit subtree can take several refreshes to clone. Yield to input
  // and gameplay between chunks instead of blocking a whole animation.
  function yieldToGame() {
    if (performance.now() - slice < 7) return;
    return new Promise<void>((resolve) =>
      setTimeout(() => {
        slice = performance.now();
        resolve();
      }, 0),
    );
  }
  const encoder = new DisplayEncoder();
  let context: Context<HTMLElement> | undefined;
  let closed = false;
  let dirty = true;
  let wasAnimating = false;
  const mark = () => {
    dirty = true;
  };
  const observer = new MutationObserver(mark);
  observer.observe(root, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  const events = [
    "focusin",
    "focusout",
    "scroll",
    "load",
    "transitionend",
    "animationend",
    "pointerup",
    "pointerdown",
  ];
  for (const event of events) root.addEventListener(event, mark, true);
  window.addEventListener("resize", mark);
  return {
    async capture(
      force: boolean,
      binary = false,
      _view = false,
      codecs = 0,
      pressure = -Infinity,
      recording = false,
    ) {
      if (closed || document.hidden) return null;
      const animating = root
        .getAnimations({ subtree: true })
        .some((a) => a.playState === "running");
      // A Web Animations effect can finish without a DOM mutation or CSS animationend.
      const dynamic =
        root.matches("canvas,video") || !!root.querySelector("canvas,video");
      const refresh = dirty || animating || wasAnimating;
      wasAnimating = animating;
      if (!force && !refresh && !dynamic) return null;
      const layer = canvasLayer
        ? root.querySelector<HTMLCanvasElement>(canvasLayer)
        : null;
      const paint = layer ? paintedAt?.(layer) : undefined;
      // The app can mark an unchanged surface without reading its pixels.
      if (
        !force &&
        !refresh &&
        cached &&
        layer === lastLayer &&
        paint !== undefined &&
        paint === lastPaint
      )
        return null;
      dirty = false;
      const bounds = root.getBoundingClientRect();
      const { width, height } = bounds;
      if (!width || !height) return null;
      try {
        const capturedAt = performance.timeOrigin + performance.now();
        // Reuse font, image and computed-style caches across frames. The
        // live DOM is still sampled each time, including controls above a canvas.
        if (!context || context.width !== width || context.height !== height) {
          cached = undefined;
          if (context) destroyContext(context);
          context = await createContext(root, {
            width,
            height,
            scale: Math.min(1, 1024 / Math.max(width, height)),
            style: { margin: "0" },
            includeStyleProperties: styleProperties,
            onCloneEachNode: yieldToGame,
            features: { restoreScrollPosition: true },
          });
          if (closed) {
            destroyContext(context);
            return null;
          }
          await warmSandbox(context);
          if (closed) return null;
        }
        slice = performance.now();
        const copy =
          !refresh &&
          layer === lastLayer &&
          layer &&
          cached &&
          context.width === width &&
          context.height === height;
        const canvas = copy ? cached! : await domToCanvas(context);
        cached = layer ? canvas : undefined;
        lastLayer = layer ?? undefined;
        lastPaint = paint;
        if (closed) return null;
        // Fill transparent pixels behind the app. A backgroundColor option
        // would override the root's own CSS color during rasterization.
        const ctx = canvas.getContext("2d")!;
        if (copy && layer) {
          const rect = layer.getBoundingClientRect();
          const x = Math.round(
            ((rect.left - bounds.left) * canvas.width) / width,
          );
          const y = Math.round(
            ((rect.top - bounds.top) * canvas.height) / height,
          );
          const w = Math.round((rect.width * canvas.width) / width);
          const h = Math.round((rect.height * canvas.height) / height);
          ctx.fillStyle = "#000";
          ctx.fillRect(x, y, w, h);
          if (getComputedStyle(layer).objectFit === "contain") {
            const fit = Math.min(w / layer.width, h / layer.height);
            const dw = layer.width * fit,
              dh = layer.height * fit;
            ctx.drawImage(layer, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
          } else ctx.drawImage(layer, x, y, w, h);
        }
        if (!copy) {
          ctx.save();
          ctx.globalCompositeOperation = "destination-over";
          ctx.fillStyle = "#000";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.restore();
        }
        return await encoder.capture(
          canvas,
          copy && paint !== undefined && !force ? paint : capturedAt,
          force,
          binary,
          codecs,
          false,
          pressure,
          recording,
        );
      } catch (error) {
        dirty = true;
        throw error;
      }
    },
    close() {
      closed = true;
      cached = undefined;
      if (context) destroyContext(context);
      encoder.close();
      observer.disconnect();
      window.removeEventListener("resize", mark);
      for (const event of events) root.removeEventListener(event, mark, true);
    },
  };
}
