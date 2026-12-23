import { HEADER_LEN, IDLE, MESSAGE_OFFSET, REPLIED, REQUESTED } from "./abi.ts";

export interface Reply {
  errno: number;
  /** First result value, for example a byte count or a new descriptor. */
  value: bigint;
  /** View into shared memory. Only valid until the next call. */
  data: Uint8Array;
}

/** The guest's end of the syscall channel. `call` sleeps until the kernel has answered. */
export class SyscallChannel {
  readonly #state: Int32Array;
  readonly #view: DataView;
  readonly #bytes: Uint8Array;
  readonly #ring: () => void;

  constructor(buffer: SharedArrayBuffer, ring: () => void) {
    this.#state = new Int32Array(buffer, 0, 1);
    this.#view = new DataView(buffer, MESSAGE_OFFSET);
    this.#bytes = new Uint8Array(buffer, MESSAGE_OFFSET);
    this.#ring = ring;
  }

  /** The payload area. Fill it in place and pass the length to `call`. */
  get payload(): Uint8Array {
    return this.#bytes.subarray(HEADER_LEN);
  }

  call(op: number, args: readonly (number | bigint)[], dataLength = 0): Reply {
    const view = this.#view;
    view.setUint32(0, op, true);
    view.setUint32(4, dataLength, true);
    for (let i = 0; i < 6; i++) view.setBigUint64(8 + i * 8, BigInt.asUintN(64, BigInt(args[i] ?? 0)), true);

    Atomics.store(this.#state, 0, REQUESTED);
    this.#ring();
    while (Atomics.load(this.#state, 0) !== REPLIED) Atomics.wait(this.#state, 0, REQUESTED);
    Atomics.store(this.#state, 0, IDLE);

    const length = view.getUint32(4, true);
    return {
      errno: view.getUint32(0, true),
      value: view.getBigUint64(8, true),
      data: this.#bytes.subarray(HEADER_LEN, HEADER_LEN + length),
    };
  }
}
