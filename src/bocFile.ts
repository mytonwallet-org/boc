import { Cell } from '@ton/core';

export const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();

export function crc32c(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export type FileCell = {
  index: number; start: number; end: number; descriptor: Uint8Array; hashes: Uint8Array; data: Uint8Array; refs: Uint8Array[]; refIndexes: number[];
  exotic: boolean; level: number; cell?: Cell;
};
export type HeaderPart = { name: string; bytes: Uint8Array };
export type BocFile = {
  header: HeaderPart[]; cells: FileCell[]; crc: Uint8Array | null; crcOk: boolean | null; refSize: number; hasCrc: boolean;
  cellCount: number; cellsSize: number; rootIndex: number; rootCount: number; rootIndexes: number[];
};

// Splits a bag of cells into its container parts byte for byte, so every byte of the file can be named.
export function parseFile(file: Uint8Array): BocFile {
  let at = 0;
  const take = (name: string, length: number) => {
    if (at + length > file.length) throw new Error(`file ends inside ${name}`);
    const bytes = file.subarray(at, at + length);
    at += length;
    return bytes;
  };
  const number = (bytes: Uint8Array) => bytes.reduce((sum, byte) => sum * 256 + byte, 0);

  const magic = take('magic', 4);
  if (toHex(magic) !== 'B5EE9C72') throw new Error('not a bag of cells: magic is not B5EE9C72');
  const flags = take('flags', 1);
  const refSize = flags[0] & 7;
  const hasIndex = Boolean(flags[0] & 0x80);
  const hasCrc = Boolean(flags[0] & 0x40);
  const offsetSize = take('offset size', 1);
  const cellCount = take('cell count', refSize);
  const rootCount = take('root count', refSize);
  const absentCount = take('absent count', refSize);
  const cellsSize = take('cells size', offsetSize[0]);
  const roots = take('root list', number(rootCount) * refSize);
  const index = hasIndex ? take('index', number(cellCount) * offsetSize[0]) : null;

  const cells: FileCell[] = [];
  for (let i = 0; i < number(cellCount); i++) {
    const start = at;
    const descriptor = take(`cell ${i} descriptor`, 2);
    const level = descriptor[0] >> 5;
    const exotic = Boolean(descriptor[0] & 8);
    // A cell stored with its hashes carries one hash and one depth per significant level.
    const stored = descriptor[0] & 16 ? ([1, 2, 2, 3, 2, 3, 3, 4][level]) : 0;
    const hashes = take(`cell ${i} hashes`, stored * 34);
    const data = take(`cell ${i} data`, Math.ceil(descriptor[1] / 2));
    const refs: Uint8Array[] = [];
    for (let r = 0; r < (descriptor[0] & 7); r++) refs.push(take(`cell ${i} ref ${r}`, refSize));
    cells.push({ index: i, start, end: at - 1, descriptor, hashes, data, refs, refIndexes: refs.map(number), exotic, level });
  }
  const crc = hasCrc ? take('crc32c', 4) : null;
  if (at !== file.length) throw new Error(`${file.length - at} bytes after the end of the bag`);

  const header: HeaderPart[] = [
    { name: 'magic', bytes: magic }, { name: 'flags', bytes: flags }, { name: 'offsetSize', bytes: offsetSize },
    { name: 'cellCount', bytes: cellCount }, { name: 'rootCount', bytes: rootCount }, { name: 'absentCount', bytes: absentCount },
    { name: 'cellsSize', bytes: cellsSize }, { name: 'roots', bytes: roots }, ...(index ? [{ name: 'index', bytes: index }] : []),
  ];
  const crcOk = crc ? (crc[0] | (crc[1] << 8) | (crc[2] << 16) | (crc[3] << 24)) >>> 0 === crc32c(file.subarray(0, file.length - 4)) : null;
  const parsed: BocFile = {
    header, cells, crc, crcOk, refSize, hasCrc, rootCount: number(rootCount),
    cellCount: number(cellCount), cellsSize: number(cellsSize), rootIndex: number(roots.subarray(0, refSize)),
    rootIndexes: Array.from({ length: number(rootCount) }, (_, r) => number(roots.subarray(r * refSize, (r + 1) * refSize))),
  };
  const drawn = [...header.map((part) => part.bytes), ...cells.flatMap((cell) => [cell.descriptor, cell.hashes, cell.data, ...cell.refs]), ...(crc ? [crc] : [])];
  if (drawn.map(toHex).join('') !== toHex(file)) throw new Error('parsed parts do not add up to the file');
  if (crcOk === false) return parsed;

  // A cell many parents share is attached once: walking every path would take 2^depth steps on a crafted file.
  const attach = (cell: Cell, i: number) => {
    if (cells[i].cell) return;
    cells[i].cell = cell;
    cell.refs.forEach((ref, r) => attach(ref, cells[i].refIndexes[r]));
  };
  Cell.fromBoc(Buffer.from(file)).forEach((root, r) => attach(root, parsed.rootIndexes[r]));
  return parsed;
}
