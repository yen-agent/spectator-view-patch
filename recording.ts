import { videoFile } from "./video-range";
import { FinishQueue } from "./finish-queue";
import { ReplayCapture, type CapturePlan } from "./replay-capture";
import type { Recovery } from "./recovery";
import type { Replay } from "./replay-data";
import { encoding } from "./quality";
import { TakeWriter } from "./take-writer";
import { store, type StoredTake } from "./store";
// "2026-12-15-142507": sorts by time and reads as a date in Downloads.
const stamp = (ms: number) => {
  const d = new Date(ms),
    p = (n: number) => String(n).padStart(2, "0");
  return (
    d.getFullYear() +
    "-" +
    p(d.getMonth() + 1) +
    "-" +
    p(d.getDate()) +
    "-" +
    p(d.getHours()) +
    p(d.getMinutes()) +
    p(d.getSeconds())
  );
};
export type Clip = { url: string; file: File; saved: boolean; label: string };
export type Take = {
  id: number;
  key: string;
  startedAt: number;
  seconds: number;
  clips: Clip[];
  width: number;
  height: number;
  poster?: string;
  /** Written to this browser's storage; survives reloads and closed tabs. */
  stored: boolean;
  /** Recovered from storage after the tab closed mid-take. */
  recovered?: boolean;
  fresh?: boolean;
  replay?: Replay;
  recovery?: Recovery;
  renderProgress?: number;
};
function posterOf(canvas: HTMLCanvasElement) {
  return new Promise<Blob | undefined>((resolve) => {
    try {
      const c = document.createElement("canvas");
      const k = 320 / Math.max(canvas.width, canvas.height);
      c.width = Math.round(canvas.width * k);
      c.height = Math.round(canvas.height * k);
      c.getContext("2d")!.drawImage(canvas, 0, 0, c.width, c.height);
      c.toBlob((b) => resolve(b ?? undefined), "image/jpeg", 0.8);
    } catch {
      resolve(undefined);
    }
  });
}

function encoder(
  canvas: HTMLCanvasElement,
  audio?: MediaStream,
  high = false,
  camera?: MediaStreamTrack,
) {
  if (!canvas.captureStream || !window.MediaRecorder)
    throw Error("Video recording is unavailable. Try a different browser.");
  // Studio already draws at 30 Hz. A second independent sampling timer
  // can skip a completed frame when the two clocks drift apart.
  const stream = camera
    ? new MediaStream([camera.clone()])
    : canvas.captureStream();
  const size = camera?.getSettings();
  for (const track of audio?.getAudioTracks() ?? []) stream.addTrack(track);
  const { videoBitsPerSecond, audioBitsPerSecond, level } = encoding(
    size?.width || canvas.width,
    size?.height || canvas.height,
    high,
  );
  const sound = stream.getAudioTracks().length > 0;
  const avc = (profile: string) =>
    'video/mp4;codecs="avc1.' +
    profile +
    level +
    (sound ? ",mp4a.40.2" : "") +
    '"';
  // Prefer resolution-appropriate AVC, then let the browser choose its
  // MP4 encoder. Some devices report support but reject the constructor.
  const formats = [
    avc("6400"),
    avc("42E0"),
    "video/mp4",
    sound ? 'video/webm;codecs="vp9,opus"' : "video/webm;codecs=vp9",
    sound ? 'video/webm;codecs="vp8,opus"' : "video/webm;codecs=vp8",
    "video/webm",
    "",
  ];
  for (const mimeType of formats) {
    try {
      if (mimeType && !MediaRecorder.isTypeSupported(mimeType)) continue;
      return new MediaRecorder(stream, {
        ...(mimeType ? { mimeType } : {}),
        videoBitsPerSecond,
        ...(sound ? { audioBitsPerSecond } : {}),
        // A key frame every second lets the MP4 muxer emit a fragment each
        // second, so every second is written to storage as it is recorded.
        videoKeyFrameIntervalDuration: 1000,
      } as MediaRecorderOptions);
    } catch {
      /* Try the next supported encoder. */
    }
  }
  stream.getVideoTracks().forEach((t) => t.stop());
  throw Error(
    "This browser could not encode the video. Try a lower resolution.",
  );
}
function release(recorder: MediaRecorder) {
  recorder.stream.getVideoTracks().forEach((t) => t.stop());
}
/** Bound a finalization step so a stalled capture or storage write can
 *  never wedge the studio on "Saving take…". The quick clip is already
 *  safe in the writer, so the take lands without the optional extras. */
function bounded<T>(
  step: Promise<T> | undefined,
  ms: number,
): Promise<T | undefined> {
  if (!step) return Promise.resolve(undefined);
  return Promise.race([
    step,
    new Promise<undefined>((resolve) =>
      setTimeout(() => resolve(undefined), ms),
    ),
  ]);
}
export function preflight(canvas: HTMLCanvasElement, high = false) {
  const rec = encoder(canvas, undefined, high);
  release(rec);
}
export class Recording {
  takes: Take[] = [];
  readonly exports = new FinishQueue(() => this.changed());
  private capture?: ReplayCapture;
  get finishingLocally() {
    return !!this.capture;
  }
  cancelExport(take: Take) {
    this.exports.cancel(take);
    void store.finishReplay(take.key).catch(() => {});
    this.changed();
  }
  private encoders: MediaRecorder[] = [];
  writer?: TakeWriter;
  private serial = 0;
  startedAt = 0;
  active = false;
  busy = false;
  get unsaved() {
    return this.takes.some((t) => !t.stored && t.clips.some((c) => !c.saved));
  }
  /** Restore committed fragments without modifying a take being written in another tab. */
  async restore() {
    let stored: StoredTake[] = [];
    try {
      stored = await store.takes();
    } catch {
      return;
    }
    const known = new Set(this.takes.map((t) => t.key));
    for (const meta of stored) {
      if (known.has(meta.key) || meta.key === this.current) continue;
      if (meta.capturing && !(await store.recover(meta.key).catch(() => false)))
        continue;
      const clips: Clip[] = [];
      for (const [i, c] of meta.clips.entries()) {
        const blob = await store
          .clip(meta.key, c.slot ?? i, c.type)
          .catch(() => null);
        if (!blob?.size) continue;
        const file = await videoFile(blob, c);
        clips.push({
          url: URL.createObjectURL(file),
          file,
          saved: !!meta.saved[i],
          label: c.label,
        });
      }
      if (!clips.length) continue;
      const recovered = meta.state === "recording";
      this.takes.push({
        id: meta.id,
        key: meta.key,
        startedAt: meta.startedAt,
        seconds: meta.seconds,
        width: meta.width,
        height: meta.height,
        clips,
        poster: meta.poster ? URL.createObjectURL(meta.poster) : undefined,
        stored: true,
        recovered,
        replay: meta.replay,
      });
      this.serial = Math.max(this.serial, meta.id);
    }
    this.takes.sort((a, b) => b.startedAt - a.startedAt);
    for (const take of this.takes) if (take.replay) this.exports.enqueue(take);
    this.changed();
  }
  markSaved(take: Take, clip: Clip) {
    clip.saved = true;
    if (!take.stored) return;
    void store.markSaved(take.key, take.clips.indexOf(clip)).catch(() => {});
  }
  private current?: string;
  constructor(
    private changed: () => void,
    private finished: (notice: string, failed: boolean) => void,
  ) {}
  async start(
    output: HTMLCanvasElement,
    audio?: MediaStream,
    extras: HTMLCanvasElement[] = [],
    high = false,
    plan?: CapturePlan,
  ) {
    if (this.busy) throw Error("Finishing your last take.");
    this.busy = true;
    this.exports.pause(true);
    const labels = [plan ? "Quick" : "Video", "Camera", "3D overlay"];
    const key = Date.now() + "-" + Math.random().toString(36).slice(2, 7);
    const writer = new TakeWriter(key, () => this.stop());
    this.writer = writer;
    let unlock: (() => void) | undefined;
    const types: string[] = [];
    let checkpointed = false;
    const meta = (state: StoredTake["state"], poster?: Blob): StoredTake => ({
      key,
      id: this.serial + 1,
      startedAt: this.startedAt,
      seconds: (Date.now() - this.startedAt) / 1000,
      width: output.width,
      height: output.height,
      clips: this.encoders.map((r, i) => ({
        label: labels[i],
        type: types[i] || r.mimeType || "video/webm",
        name: fileName(i, types[i] || r.mimeType),
      })),
      saved: this.encoders.map(() => false),
      poster,
      state,
      capturing: state === "recording" && !!plan,
    });
    const fileName = (i: number, type: string) =>
      "spectator-view-" +
      stamp(this.startedAt) +
      "-" +
      ["video", "camera", "overlay"][i] +
      (type.includes("mp4") ? ".mp4" : ".webm");
    this.current = key;
    let failed = false,
      stopped = 0,
      started = false;
    const complete = async () => {
      if (!started || ++stopped !== this.encoders.length) return;
      const id = ++this.serial;
      const seconds = (Date.now() - this.startedAt) / 1000;
      const poster = await posterOf(output);
      const recovery = this.capture?.recovery;
      let replay: Replay | undefined;
      try {
        replay = await bounded(this.capture?.finish(), 8000);
      } catch {
        replay = undefined;
      }
      this.capture = undefined;
      const final = { ...meta("done", poster), id, seconds, replay };
      try {
        await bounded(writer.finish(final), 8000);
      } catch {
        /* The take still lands from whatever the writer flushed. */
      }
      unlock?.();
      if (plan && (!replay || !writer.stored)) {
        recovery?.cancel();
        void store.finishReplay(key).catch(() => {});
      }
      const clips: Clip[] = [];
      for (const [i, clip] of final.clips.entries()) {
        const file = await writer.file(i, clip).catch(() => null);
        if (!file?.size) {
          failed = true;
          continue;
        }
        clips.push({
          url: URL.createObjectURL(file),
          file,
          saved: false,
          label: clip.label,
        });
      }
      this.current = undefined;
      this.writer = undefined;
      for (const t of this.takes) t.fresh = false;
      if (clips.length) {
        this.takes.unshift({
          id,
          key,
          startedAt: this.startedAt,
          seconds,
          clips,
          width: output.width,
          height: output.height,
          poster: poster ? URL.createObjectURL(poster) : undefined,
          stored: writer.stored,
          fresh: true,
          replay: writer.stored ? replay : undefined,
          recovery: writer.stored && replay ? recovery : undefined,
        });
      }
      this.encoders = [];
      this.busy = false;
      if (clips.length && replay && writer.stored)
        this.exports.enqueue(this.takes[0]);
      this.exports.pause(false);
      const notice = writer.stored
        ? writer.notice ||
          (plan
            ? replay
              ? "Small video ready. Open Takes to share."
              : "Only the small video is available in Takes."
            : "Take " + id + " saved in this browser.")
        : (writer.notice || "Take " + id + " ready.") +
          " Share it before closing the tab.";
      this.finished(
        failed
          ? "Recording interrupted. Check Takes for available files."
          : notice,
        failed,
      );
      this.changed();
    };
    try {
      for (const [i, canvas] of [output, ...extras].entries()) {
        const r = encoder(canvas, i === 0 ? audio : undefined, high);
        this.encoders.push(r);
        r.ondataavailable = (e) => {
          if (!e.data.size) return;
          types[i] ||= e.data.type;
          const checkpoint = !checkpointed || i === 0;
          writer.append(i, e.data, checkpoint ? meta("recording") : undefined);
          checkpointed = true;
        };
        r.onstop = () => {
          release(r);
          complete();
        };
        r.onerror = () => {
          failed = true;
          this.stop();
        };
      }
      this.startedAt = Date.now();
      if (plan) {
        const held = new Promise<void>((resolve) => {
          unlock = resolve;
        });
        if (navigator.locks)
          void navigator.locks
            .request("capture:" + key, () => held)
            .catch(() => {});
        // Register the take before writing any private sources, so an
        // interrupted start can be cleaned up on the next launch.
        void store.putTake(meta("recording")).catch(() => {});
      }
      for (const r of this.encoders) r.start(1000);
      if (plan) {
        try {
          this.capture = new ReplayCapture(
            key,
            plan,
            encoder(output, audio, true, plan.camera),
            true,
          );
        } catch {
          /* Quick recording remains available on constrained devices. */
        }
      }
      started = true;
      this.active = true;
      this.changed();
    } catch (e) {
      for (const r of this.encoders) {
        r.ondataavailable = null;
        r.onstop = null;
        r.onerror = null;
        if (r.state !== "inactive") r.stop();
        release(r);
      }
      this.encoders = [];
      this.busy = false;
      this.current = undefined;
      this.writer = undefined;
      this.capture?.stop();
      this.capture = undefined;
      unlock?.();
      if (plan) void store.remove(key).catch(() => {});
      this.exports.pause(false);
      throw extras.length
        ? Error(
            "Could not start all three videos. Lower the resolution or turn off separate layers.",
          )
        : e;
    }
  }
  stop() {
    if (!this.active) return;
    this.active = false;
    this.capture?.stop();
    for (const r of this.encoders) if (r.state !== "inactive") r.stop();
    this.changed();
  }
  discard(take: Take) {
    this.exports.cancel(take);
    for (const c of take.clips) URL.revokeObjectURL(c.url);
    if (take.poster) URL.revokeObjectURL(take.poster);
    void store.remove(take.key).catch(() => {});
    this.takes = this.takes.filter((t) => t !== take);
    this.changed();
  }
}
