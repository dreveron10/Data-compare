// Export a video file to MP4 with something drawn over every frame.
// The file itself is read frame by frame (WebCodecs, through Mediabunny), each frame goes through
// `paint`, and the result is encoded as H.264. The sound track is copied across as it is when MP4
// can hold it, and re-encoded otherwise. Nothing is played, so it runs as fast as the computer can
// and no frame is dropped.

export interface VideoExportOptions {
  /** widest picture written, in pixels (taller or narrower videos keep their shape) */
  maxWidth: number;
  /** draw one output frame: `drawFrame` puts the video's picture into the given box of the canvas */
  paint: (ctx: CanvasRenderingContext2D, W: number, H: number, drawFrame: (x: number, y: number, w: number, h: number) => void, videoTime: number) => void;
  onProgress?: (fraction: number) => void;
  /** set `stop` to true to cancel */
  state?: { stop: boolean };
}
export interface VideoExportResult { blob: Blob; sound: boolean }

/** thrown when this browser or this file cannot go through the frame-by-frame export */
export class VideoExportUnsupported extends Error {}
export class VideoExportCanceled extends Error {}

export const canExportVideo = () => typeof VideoEncoder !== "undefined" && typeof VideoDecoder !== "undefined";

export async function exportVideoMp4(file: Blob, o: VideoExportOptions): Promise<VideoExportResult> {
  if (!canExportVideo()) throw new VideoExportUnsupported("This browser has no video encoder for web pages.");
  const { ALL_FORMATS, BlobSource, BufferTarget, Conversion, ConversionCanceledError, Input, Mp4OutputFormat, Output, QUALITY_HIGH } = await import("mediabunny");
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack().catch(() => null);
    if (!track) throw new VideoExportUnsupported("No video track could be read from this file.");
    const w0 = await track.getDisplayWidth(), h0 = await track.getDisplayHeight();
    const k = Math.min(1, o.maxWidth / w0);
    const W = Math.round((w0 * k) / 2) * 2, H = Math.round((h0 * k) / 2) * 2;
    const canvas = document.createElement("canvas"); // a page canvas, so the site's fonts are there
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext("2d", { alpha: false })!;
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
    const conversion = await Conversion.init({
      input, output, tracks: "primary", showWarnings: false,
      video: {
        codec: "avc", quality: QUALITY_HIGH, allowTransformationMetadata: false,
        processedWidth: W, processedHeight: H,
        process: (sample) => {
          o.paint(ctx, W, H, (x, y, w, h) => sample.draw(ctx, x, y, w, h), sample.timestamp);
          return canvas;
        },
      },
    });
    if (!conversion.isValid || !conversion.utilizedTracks.some((t) => t.type === "video")) {
      throw new VideoExportUnsupported("This browser cannot decode this video or encode H.264.");
    }
    const sound = conversion.utilizedTracks.some((t) => t.type === "audio");
    let timer = 0;
    conversion.onProgress = (p) => o.onProgress?.(p);
    if (o.state) timer = window.setInterval(() => { if (o.state!.stop) void conversion.cancel(); }, 150);
    try { await conversion.execute(); }
    catch (e) { if (e instanceof ConversionCanceledError) throw new VideoExportCanceled(); throw e; }
    finally { window.clearInterval(timer); }
    return { blob: new Blob([output.target.buffer!], { type: "video/mp4" }), sound };
  } finally {
    input.dispose();
  }
}
