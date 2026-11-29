/**
 * Decoded pictures from the feed's worker to the renderer, through shared
 * memory: a triple buffer in one SharedArrayBuffer, so neither side ever
 * waits for the other.
 *
 * Three slots, each big enough for one NV12 picture of the stream's size. The
 * writer (the worker) owns one ("back") and fills it; the reader (the render
 * loop) owns one ("front") and uploads from it; the third is the newest
 * finished picture ("middle"). Publishing and taking are one Atomics.exchange
 * each on the middle index, with a bit saying whether it holds a picture the
 * reader has not taken:
 *   writer: fill back; back = exchange(middle, back | FRESH)
 *   reader: if middle has FRESH: front = exchange(middle, front)
 * The writer always has a slot to fill (a picture the reader never took is
 * simply overwritten next time: only the newest matters), and the reader
 * always has the last picture it took. Message passing is not involved, so
 * pictures move even while the main thread's event loop is busy (it gets one
 * turn per XR frame).
 *
 * A new stream size larger than the slots needs new memory: the worker makes
 * a new FrameSlots and posts its buffer (the renderer adopts it on the next
 * message turn).
 */
/** The size of one packed NV12 picture: [width]x[height] of Y, then half as much interleaved UV. */
export function nv12Bytes(width: number, height: number): number {
  return width * height + width * (height >> 1);
}

const FRESH = 4;
const INDEX_MASK = 3;
const MIDDLE = 0;
const CAPACITY = 1;
/** Per slot, in Int32s: width, height, rotation, seq. */
const SLOT_INTS = 4;
const HEADER_INTS = 4 + 3 * SLOT_INTS;
/** Then one Float64 per slot: ptsUs. */
const HEADER_BYTES = HEADER_INTS * 4 + 3 * 8;

export interface FrameInfo {
  width: number;
  height: number;
  /** Degrees clockwise to turn the picture upright (the stream's CONFIG rotation). */
  rotation: number;
  /** Increases by one per picture published. */
  seq: number;
  ptsUs: number;
}

export interface FrameView extends FrameInfo {
  /** The picture, packed NV12: width*height bytes of Y, then width*height/2 of interleaved UV. */
  nv12: Uint8Array;
}

export class FrameSlots {
  readonly buffer: SharedArrayBuffer;
  readonly capacity: number;
  private readonly ints: Int32Array;
  private readonly pts: Float64Array;
  private readonly data: Uint8Array[];
  /** The writer's slot (writer side only). */
  private back = 0;
  /** The reader's slot (reader side only). */
  private front = 1;
  private seq = 0;

  private constructor(buffer: SharedArrayBuffer) {
    this.buffer = buffer;
    this.ints = new Int32Array(buffer, 0, HEADER_INTS);
    this.pts = new Float64Array(buffer, HEADER_INTS * 4, 3);
    this.capacity = this.ints[CAPACITY]!;
    this.data = [0, 1, 2].map((i) => new Uint8Array(buffer, HEADER_BYTES + i * this.capacity, this.capacity));
  }

  /** New slots for pictures up to [width]x[height] (the writer makes them). */
  static create(width: number, height: number): FrameSlots {
    const capacity = Math.ceil(nv12Bytes(width, height) / 8) * 8;
    const buffer = new SharedArrayBuffer(HEADER_BYTES + 3 * capacity);
    const ints = new Int32Array(buffer, 0, HEADER_INTS);
    ints[CAPACITY] = capacity;
    ints[MIDDLE] = 2; // slot 0 is the writer's, 1 the reader's, 2 the middle; nothing fresh yet
    return new FrameSlots(buffer);
  }

  /** The reader's side of slots the writer made. */
  static attach(buffer: SharedArrayBuffer): FrameSlots {
    return new FrameSlots(buffer);
  }

  /** Writer: the buffer to decode the next picture into, or null when it does not fit (make new slots). */
  writeTarget(width: number, height: number): Uint8Array | null {
    const bytes = nv12Bytes(width, height);
    return bytes > this.capacity ? null : this.data[this.back].subarray(0, bytes);
  }

  /** Writer: the picture in the write target is complete; it becomes the newest. */
  publish(width: number, height: number, rotation: number, ptsUs: number): void {
    const base = 4 + this.back * SLOT_INTS;
    this.ints[base] = width;
    this.ints[base + 1] = height;
    this.ints[base + 2] = rotation;
    this.ints[base + 3] = ++this.seq;
    this.pts[this.back] = ptsUs;
    // The exchange orders the writes above before the reader's exchange that takes this slot.
    this.back = Atomics.exchange(this.ints, MIDDLE, this.back | FRESH) & INDEX_MASK;
  }

  /** Reader: the newest picture if one was published since the last call, else null (never waits). */
  takeLatest(): FrameView | null {
    if ((Atomics.load(this.ints, MIDDLE) & FRESH) === 0) return null;
    this.front = Atomics.exchange(this.ints, MIDDLE, this.front) & INDEX_MASK;
    return this.view(this.front);
  }

  private view(slot: number): FrameView {
    const base = 4 + slot * SLOT_INTS;
    const width = this.ints[base];
    const height = this.ints[base + 1];
    return {
      width,
      height,
      rotation: this.ints[base + 2],
      seq: this.ints[base + 3],
      ptsUs: this.pts[slot],
      nv12: this.data[slot].subarray(0, nv12Bytes(width, height)),
    };
  }
}
