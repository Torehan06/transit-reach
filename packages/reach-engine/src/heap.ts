/** Indexed binary min-heap over integer ids with Float64 keys (decrease-key supported). */
export class MinHeap {
  private ids: Int32Array;
  private keys: Float64Array;
  private pos: Int32Array; // id -> heap index, -1 when absent
  size = 0;
  constructor(capacity: number) {
    this.ids = new Int32Array(capacity);
    this.keys = new Float64Array(capacity);
    this.pos = new Int32Array(capacity).fill(-1);
  }
  /** Insert id or lower its key. Returns true when the heap changed. */
  pushOrDecrease(id: number, key: number): boolean {
    const p = this.pos[id];
    if (p === -1) {
      let i = this.size++;
      this.ids[i] = id; this.keys[i] = key; this.pos[id] = i;
      this.up(i);
      return true;
    }
    if (key < this.keys[p]) { this.keys[p] = key; this.up(p); return true; }
    return false;
  }
  /** Remove and return the smallest id; its key is in `lastKey`. */
  lastKey = 0;
  pop(): number {
    const top = this.ids[0];
    this.lastKey = this.keys[0];
    this.pos[top] = -1;
    const last = --this.size;
    if (last > 0) {
      this.ids[0] = this.ids[last]; this.keys[0] = this.keys[last]; this.pos[this.ids[0]] = 0;
      this.down(0);
    }
    return top;
  }
  private up(i: number): void {
    const { ids, keys, pos } = this;
    const id = ids[i], key = keys[i];
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      ids[i] = ids[p]; keys[i] = keys[p]; pos[ids[i]] = i;
      i = p;
    }
    ids[i] = id; keys[i] = key; pos[id] = i;
  }
  private down(i: number): void {
    const { ids, keys, pos } = this;
    const n = this.size, id = ids[i], key = keys[i];
    for (;;) {
      let c = 2 * i + 1;
      if (c >= n) break;
      if (c + 1 < n && keys[c + 1] < keys[c]) c++;
      if (keys[c] >= key) break;
      ids[i] = ids[c]; keys[i] = keys[c]; pos[ids[i]] = i;
      i = c;
    }
    ids[i] = id; keys[i] = key; pos[id] = i;
  }
}
