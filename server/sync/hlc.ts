/** A hybrid logical clock stamp: wall milliseconds, a counter, the device. Fixed width, so text order is time order. */
export type Hlc = string & { readonly __hlc: unique symbol };

const WALL = 15;
const COUNT = 6;
const STAMP = /^(\d{15})\.(\d{6})\.([\w-]{1,64})$/;

export function parseHlc(value: unknown): Hlc | null {
  return typeof value === "string" && STAMP.test(value) ? value as Hlc : null;
}

function parts(stamp: Hlc): { wall: number; count: number } {
  const [, wall, count] = STAMP.exec(stamp)!;
  return { wall: Number(wall), count: Number(count) };
}

const format = (wall: number, count: number, device: string) =>
  `${String(wall).padStart(WALL, "0")}.${String(count).padStart(COUNT, "0")}.${device}` as Hlc;

export const laterHlc = (a: Hlc | null | undefined, b: Hlc | null | undefined): Hlc | null =>
  !a ? b ?? null : !b ? a : a > b ? a : b;

/** Each stamp it gives is later than every stamp it gave or observed. */
export class HlcClock {
  private last: Hlc | null;
  private readonly device: string;
  private readonly now: () => number;
  constructor(device: string, last: Hlc | null, now: () => number = Date.now) {
    this.device = device;
    this.last = last;
    this.now = now;
  }

  tick(): Hlc {
    const wall = Math.max(this.now(), 0);
    const previous = this.last ? parts(this.last) : { wall: -1, count: 0 };
    this.last = wall > previous.wall ? format(wall, 0, this.device) : format(previous.wall, previous.count + 1, this.device);
    return this.last;
  }

  observe(stamp: Hlc): void {
    this.last = laterHlc(this.last, stamp);
  }

  get current(): Hlc | null { return this.last; }
}
