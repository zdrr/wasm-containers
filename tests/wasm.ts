/** Assembles tiny modules that rustc would never produce. */
export interface Import {
  module: string;
  name: string;
  kind?: "function" | "memory";
}

const text = (value: string) => [value.length, ...new TextEncoder().encode(value)];
const section = (id: number, items: number[][]) => {
  const body = [items.length, ...items.flat()];
  return [id, body.length, ...body];
};

/** A module with the given imports and, for `"loop"`, a start function that never returns. */
export function module(imports: Import[], start?: "loop"): number[] {
  const entry = ({ module, name, kind }: Import) => [
    ...text(module),
    ...text(name),
    ...(kind === "memory" ? [2, 0, 1] : [0, 0]),
  ];
  return [
    0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, [[0x60, 0, 0]]), // type 0: () -> ()
    ...(imports.length ? section(2, imports.map(entry)) : []),
    ...(start ? [...section(3, [[0]]), 8, 1, 0, ...section(10, [[7, 0, 0x03, 0x40, 0x0c, 0, 0x0b, 0x0b]])] : []),
  ];
}
