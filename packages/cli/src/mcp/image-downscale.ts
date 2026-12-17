/**
 * Downscale an encoded image to a JPEG under a byte cap.
 *
 * Uses Bun's native `Bun.Image`. The installed bun-types do not declare it yet,
 * so this file carries a minimal local interface and detects the API at
 * runtime. Under Node, or a Bun without `Bun.Image`, it reports that
 * downscaling is unavailable instead of throwing.
 */

interface BunImageInstance {
  metadata(): Promise<{ width: number; height: number; format?: string }>;
  resize(width: number): BunImageInstance;
  jpeg(options?: { quality?: number }): BunImageInstance;
  bytes(): Promise<Uint8Array>;
}

type BunImageConstructor = new (input: Uint8Array) => BunImageInstance;

/** Widths and JPEG qualities to try, largest first, until one fits the cap. */
const DOWNSCALE_STEPS: ReadonlyArray<{ width: number; quality: number }> = [
  { width: 1600, quality: 75 },
  { width: 1280, quality: 70 },
  { width: 960, quality: 65 },
  { width: 640, quality: 60 },
];

export interface DownscaledImage {
  ok: true;
  bytes: Uint8Array;
  mime: "image/jpeg";
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
}

export interface DownscaleFailure {
  ok: false;
  error: string;
}

function bunImageConstructor(): BunImageConstructor | null {
  const bun = (globalThis as { Bun?: { Image?: unknown } }).Bun;
  return typeof bun?.Image === "function" ? (bun.Image as BunImageConstructor) : null;
}

export function isImageDownscaleAvailable(): boolean {
  return bunImageConstructor() !== null;
}

/** Read an encoded image's pixel size, or null when it cannot be read here. */
export async function readImageSize(source: Uint8Array): Promise<{ width: number; height: number } | null> {
  const BunImage = bunImageConstructor();
  if (!BunImage) return null;
  try {
    const { width, height } = await new BunImage(source).metadata();
    return width > 0 && height > 0 ? { width, height } : null;
  } catch {
    return null;
  }
}

export async function downscaleImageToJpeg(
  source: Uint8Array,
  maxBytes: number,
): Promise<DownscaledImage | DownscaleFailure> {
  const BunImage = bunImageConstructor();
  if (!BunImage) {
    return { ok: false, error: "Image downscaling needs the Bun runtime (Bun.Image is unavailable)." };
  }
  try {
    const { width: sourceWidth, height: sourceHeight } = await new BunImage(source).metadata();
    if (!(sourceWidth > 0) || !(sourceHeight > 0)) {
      return { ok: false, error: "Image has no readable dimensions." };
    }
    for (const step of DOWNSCALE_STEPS) {
      const width = Math.min(step.width, sourceWidth);
      const bytes = await new BunImage(source).resize(width).jpeg({ quality: step.quality }).bytes();
      if (bytes.byteLength <= maxBytes) {
        return {
          ok: true,
          bytes,
          mime: "image/jpeg",
          width,
          height: Math.max(1, Math.round((sourceHeight * width) / sourceWidth)),
          sourceWidth,
          sourceHeight,
        };
      }
    }
    return { ok: false, error: `No downscaled JPEG fit under ${maxBytes} bytes.` };
  } catch (error) {
    return { ok: false, error: `Image could not be downscaled: ${error instanceof Error ? error.message : String(error)}` };
  }
}
