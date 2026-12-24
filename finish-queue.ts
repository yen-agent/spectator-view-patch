import { videoFile } from "./video-range";
import { FINISHED } from "./replay-data";
import { store, type StoredClip } from "./store";
import type { Take } from "./recording";

export class FinishQueue {
  private jobs: Take[] = [];
  private worker?: Worker;
  private active?: Take;
  private paused = false;
  constructor(private changed: () => void) {}

  pause(value: boolean) {
    this.paused = value;
    this.worker?.postMessage({ pause: value });
    if (!value) this.next();
  }
  enqueue(take: Take) {
    if (!take.replay || this.jobs.includes(take) || this.active === take)
      return;
    take.renderProgress = 0;
    this.jobs.push(take);
    this.next();
    this.changed();
  }
  cancel(take: Take) {
    this.jobs = this.jobs.filter((t) => t !== take);
    if (this.active === take) this.release();
    take.recovery?.cancel();
    take.recovery = undefined;
    take.replay = undefined;
    take.renderProgress = undefined;
  }
  private release() {
    this.worker?.terminate();
    this.worker = undefined;
    this.active = undefined;
    this.next();
  }
  private next() {
    if (this.paused || this.active) return;
    const take = this.jobs.shift();
    if (!take?.replay) return;
    this.active = take;
    let silence: ReturnType<typeof setTimeout> | undefined;
    const fail = () => {
      if (this.active !== take) return;
      clearTimeout(silence);
      take.renderProgress = -1;
      this.release();
      this.changed();
    };
    try {
      const url = new URL("./finish-worker.ts", import.meta.url);
      const worker = (this.worker = new Worker(url, { type: "module" }));
      // A module worker whose script fails to load may never fire an
      // error event, which would wedge the queue on this job forever.
      // Probe the script URL alongside: a failed fetch fails the job
      // after a grace period, while a pending one (a slow network, or
      // a test holding the request) proves nothing either way. A worker
      // that has already reported in is never failed by the probe.
      let heard = false;
      const probeFailed = () => {
        setTimeout(() => {
          if (!heard) fail();
        }, 5000);
      };
      void fetch(url).then(
        (res) => {
          if (!res.ok) probeFailed();
        },
        probeFailed,
      );
      // A worker that loads but never reports is just as stuck. Any
      // message resets the clock; a full minute of silence fails it.
      const arm = () => {
        clearTimeout(silence);
        silence = setTimeout(fail, 60000);
      };
      arm();
      worker.onerror = fail;
      worker.onmessage = async ({ data }) => {
        if (this.worker !== worker) return;
        heard = true;
        arm();
        if (data.error) return fail();
        if (data.percent !== undefined) {
          take.renderProgress = data.percent;
          this.changed();
          return;
        }
        try {
          const meta: StoredClip | undefined = data.clip;
          if (meta) {
            const blob = await store.clip(take.key, FINISHED, meta.type);
            if (!blob.size) throw Error("Empty export");
            if (this.worker !== worker) return;
            const file = await videoFile(blob, meta);
            if (this.worker !== worker) return;
            take.clips.push({
              file,
              label: meta.label,
              saved: false,
              url: URL.createObjectURL(file),
            });
          }
          take.replay = undefined;
          take.renderProgress = undefined;
          clearTimeout(silence);
          this.release();
          this.changed();
        } catch {
          fail();
        }
      };
      if (take.recovery) {
        void take.recovery
          .flush()
          .then((frames) => {
            if (worker !== this.worker) return;
            take.recovery = undefined;
            worker.postMessage({ key: take.key, frames });
            this.changed();
          })
          .catch(fail);
      } else worker.postMessage({ key: take.key });
    } catch {
      fail();
    }
  }
}
