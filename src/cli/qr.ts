import fs from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * 依存ゼロの ISO/IEC 18004 QRコードエンコーダ（Byteモード / 誤り訂正レベルL / Version 1〜10）
 * およびターミナル向け Unicode ハーフブロック (▀ ▄ █ ' ') レンダラ。
 *
 * LAN URL (例: http://192.168.x.x:3456/?token=...) のような約60〜270バイトの文字列を
 * スマホカメラで確実に読み取れるコンパクトな QR コードとして端末へ描画する。
 */

interface VersionSpec {
  version: number;
  size: number;
  totalDataCodewords: number;
  eccPerBlock: number;
  group1Blocks: number;
  group1DataCodewords: number;
  group2Blocks: number;
  group2DataCodewords: number;
  alignmentCenters: number[];
}

// ISO/IEC 18004 Table 9 (Error Correction Level L, Versions 1..10) & Table E.1 (Alignment Pattern locations)
const VERSION_SPECS_L: readonly VersionSpec[] = [
  { version: 1, size: 21, totalDataCodewords: 19, eccPerBlock: 7, group1Blocks: 1, group1DataCodewords: 19, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [] },
  { version: 2, size: 25, totalDataCodewords: 34, eccPerBlock: 10, group1Blocks: 1, group1DataCodewords: 34, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 18] },
  { version: 3, size: 29, totalDataCodewords: 55, eccPerBlock: 15, group1Blocks: 1, group1DataCodewords: 55, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 22] },
  { version: 4, size: 33, totalDataCodewords: 80, eccPerBlock: 20, group1Blocks: 1, group1DataCodewords: 80, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 26] },
  { version: 5, size: 37, totalDataCodewords: 108, eccPerBlock: 26, group1Blocks: 1, group1DataCodewords: 108, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 30] },
  { version: 6, size: 41, totalDataCodewords: 136, eccPerBlock: 18, group1Blocks: 2, group1DataCodewords: 68, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 34] },
  { version: 7, size: 45, totalDataCodewords: 156, eccPerBlock: 20, group1Blocks: 2, group1DataCodewords: 78, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 22, 38] },
  { version: 8, size: 49, totalDataCodewords: 194, eccPerBlock: 24, group1Blocks: 2, group1DataCodewords: 97, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 24, 42] },
  { version: 9, size: 53, totalDataCodewords: 232, eccPerBlock: 30, group1Blocks: 2, group1DataCodewords: 116, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 26, 46] },
  { version: 10, size: 57, totalDataCodewords: 274, eccPerBlock: 18, group1Blocks: 2, group1DataCodewords: 68, group2Blocks: 2, group2DataCodewords: 69, alignmentCenters: [6, 28, 50] },
];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, eccLen: number): Uint8Array {
  const gen = rsGeneratorPoly(eccLen);
  const rem = new Uint8Array(eccLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[eccLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < eccLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function selectVersion(byteLen: number): VersionSpec {
  for (const spec of VERSION_SPECS_L) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const totalBitsNeeded = 4 + countBits + byteLen * 8;
    if (totalBitsNeeded <= spec.totalDataCodewords * 8) {
      return spec;
    }
  }
  throw new Error(`QRコードのデータ長が上限を超えています (${byteLen} bytes > 271 bytes)`);
}

function buildFinalCodewords(payload: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator (0100)
  pushBits(0b0100, 4);
  // Character count indicator
  pushBits(payload.length, spec.version <= 9 ? 8 : 16);
  // Payload bytes
  for (let i = 0; i < payload.length; i++) {
    pushBits(payload[i], 8);
  }

  const maxBits = spec.totalDataCodewords * 8;
  // Terminator (up to 4 zero bits)
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const dataCodewords = new Uint8Array(spec.totalDataCodewords);
  const usedBytes = bits.length / 8;
  for (let i = 0; i < usedBytes; i++) {
    let b = 0;
    for (let k = 0; k < 8; k++) {
      b = (b << 1) | bits[i * 8 + k];
    }
    dataCodewords[i] = b;
  }

  // Pad codewords (0xEC, 0x11 alternating)
  const pads = [0xec, 0x11];
  for (let i = usedBytes, p = 0; i < spec.totalDataCodewords; i++, p = (p + 1) & 1) {
    dataCodewords[i] = pads[p];
  }

  // Split into RS blocks & compute ECC
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let b = 0; b < spec.group1Blocks; b++) {
    const slice = dataCodewords.subarray(offset, offset + spec.group1DataCodewords);
    dataBlocks.push(slice);
    eccBlocks.push(rsComputeEcc(slice, spec.eccPerBlock));
    offset += spec.group1DataCodewords;
  }
  for (let b = 0; b < spec.group2Blocks; b++) {
    const slice = dataCodewords.subarray(offset, offset + spec.group2DataCodewords);
    dataBlocks.push(slice);
    eccBlocks.push(rsComputeEcc(slice, spec.eccPerBlock));
    offset += spec.group2DataCodewords;
  }

  // Interleave data codewords, then ECC codewords
  const maxDataLen = Math.max(spec.group1DataCodewords, spec.group2DataCodewords);
  const out: number[] = [];
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.eccPerBlock; i++) {
    for (const blk of eccBlocks) {
      out.push(blk[i]);
    }
  }

  return Uint8Array.from(out);
}

function computeFormatBits(eccLevelBits: number, maskPattern: number): number {
  const data = (eccLevelBits << 3) | maskPattern;
  let rem = data << 10;
  for (let bit = 14; bit >= 10; bit--) {
    if ((rem >>> bit) & 1) {
      rem ^= 0x537 << (bit - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let bit = 17; bit >= 12; bit--) {
    if ((rem >>> bit) & 1) {
      rem ^= 0x1f25 << (bit - 12);
    }
  }
  return (version << 12) | rem;
}

function maskCondition(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0: return (row + col) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return col % 3 === 0;
    case 3: return (row + col) % 3 === 0;
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5: return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7: return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default: return false;
  }
}

function evaluatePenalty(modules: boolean[][]): number {
  const n = modules.length;
  let penalty = 0;

  // Rule 1: 5+ consecutive same-colored modules in row/col
  for (let r = 0; r < n; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < n; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < n; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const color = modules[r][c];
      if (
        color === modules[r][c + 1] &&
        color === modules[r + 1][c] &&
        color === modules[r + 1][c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const matchesFinder = (arr: boolean[], start: number): boolean => {
    const p1 = [true, false, true, true, true, false, true, false, false, false, false];
    const p2 = [false, false, false, false, true, false, true, true, true, false, true];
    let m1 = true;
    let m2 = true;
    for (let i = 0; i < 11; i++) {
      if (arr[start + i] !== p1[i]) m1 = false;
      if (arr[start + i] !== p2[i]) m2 = false;
      if (!m1 && !m2) return false;
    }
    return true;
  };
  for (let r = 0; r < n; r++) {
    for (let c = 0; c <= n - 11; c++) {
      if (matchesFinder(modules[r], c)) penalty += 40;
    }
  }
  const colBuf = new Array<boolean>(n);
  for (let c = 0; c < n; c++) {
    for (let r = 0; r < n; r++) colBuf[r] = modules[r][c];
    for (let r = 0; r <= n - 11; r++) {
      if (matchesFinder(colBuf, r)) penalty += 40;
    }
  }

  // Rule 4: Dark/light balance
  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (modules[r][c]) dark++;
    }
  }
  const ratioPct = (dark * 100) / (n * n);
  const k = Math.floor(Math.abs(ratioPct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

export interface QrCodeMatrix {
  version: number;
  size: number;
  mask: number;
  modules: boolean[][];
}

/**
 * UTF-8 文字列から ISO/IEC 18004 準拠の QR コードマトリクス (true=暗モジュール) を生成する。
 */
export function encodeQrCode(text: string): QrCodeMatrix {
  const payload = Buffer.from(text, "utf-8");
  const spec = selectVersion(payload.length);
  const n = spec.size;
  const codewords = buildFinalCodewords(payload, spec);

  const modules: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const isFunction: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= n || c < 0 || c >= n) return;
    modules[r][c] = dark;
    isFunction[r][c] = true;
  };

  // 1. Finder patterns + 1-module light separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const isCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFn(r, c, inOuter && (isBorder || isCenter));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // 2. Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // 3. Alignment patterns
  const centers = spec.alignmentCenters;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      // Skip corners overlapping finder patterns
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      const cr = centers[i];
      const cc = centers[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(cr + dr, cc + dc, dist === 0 || dist === 2);
        }
      }
    }
  }

  // 4. Dark module (always dark at row = 4*version + 9, col = 8)
  setFn(4 * spec.version + 9, 8, true);

  // 5. Reserve format info areas
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFn(8, n - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    setFn(n - 1 - i, 8, false);
  }

  // 6. Version info (Version 7+)
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vBits >>> i) & 1);
      const a = Math.floor(i / 3);
      const b = n - 11 + (i % 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  // 7. Place data + ECC bits in standard zigzag order
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip vertical timing column
    for (let step = 0; step < n; step++) {
      const row = upward ? n - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const col = right - dx;
        if (isFunction[row][col]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          const cw = codewords[bitIdx >>> 3];
          dark = Boolean((cw >>> (7 - (bitIdx & 7))) & 1);
          bitIdx++;
        }
        modules[row][col] = dark;
      }
    }
    upward = !upward;
  }

  // Helper to write format info bits for a given mask (ECC Level L = 0b01)
  const applyFormat = (grid: boolean[][], mask: number) => {
    const fmt = computeFormatBits(0b01, mask);
    // Copy 1: around top-left finder
    for (let i = 0; i <= 5; i++) grid[8][i] = Boolean((fmt >>> (14 - i)) & 1);
    grid[8][7] = Boolean((fmt >>> 8) & 1);
    grid[8][8] = Boolean((fmt >>> 7) & 1);
    grid[7][8] = Boolean((fmt >>> 6) & 1);
    for (let i = 9; i < 15; i++) grid[14 - i][8] = Boolean((fmt >>> (14 - i)) & 1);
    // Copy 2: bottom-left & top-right
    for (let i = 0; i < 7; i++) grid[n - 1 - i][8] = Boolean((fmt >>> (14 - i)) & 1);
    for (let i = 7; i < 15; i++) grid[8][n - 15 + i] = Boolean((fmt >>> (14 - i)) & 1);
  };

  // 8. Evaluate all 8 masks and pick the lowest penalty
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules: boolean[][] = modules;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row) => row.slice());
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!isFunction[r][c] && maskCondition(mask, r, c)) {
          candidate[r][c] = !candidate[r][c];
        }
      }
    }
    applyFormat(candidate, mask);
    const penalty = evaluatePenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return { version: spec.version, size: n, mask: bestMask, modules: bestModules };
}

/**
 * QR コードマトリクスをターミナル向け Unicode ハーフブロック文字列へ描画する。
 * ANSI カラー（黒モジュール / 白背景）を使い、ダークテーマ・ライトテーマどちらの端末でも
 * スマホカメラから確実に読み取れるコントラストを保つ。
 */
export function renderQrToTerminal(
  text: string,
  options?: { quietZone?: number; useAnsiColor?: boolean; indent?: string },
): string {
  const qr = encodeQrCode(text);
  const quiet = Math.max(1, options?.quietZone ?? 2);
  const useAnsi = options?.useAnsiColor ?? Boolean(process.stdout.isTTY && !process.env.NO_COLOR);
  const indent = options?.indent ?? "  ";

  const total = qr.size + quiet * 2;
  const isDark = (r: number, c: number): boolean => {
    const mr = r - quiet;
    const mc = c - quiet;
    if (mr < 0 || mr >= qr.size || mc < 0 || mc >= qr.size) return false;
    return qr.modules[mr][mc];
  };

  const lines: string[] = [];
  for (let r = 0; r < total; r += 2) {
    let rowStr = "";
    for (let c = 0; c < total; c++) {
      const top = isDark(r, c);
      const bottom = r + 1 < total ? isDark(r + 1, c) : false;
      if (useAnsi) {
        // FG=黒 (30), BG=明るい白 (107): 暗モジュールを前景、明モジュールを背景で描画
        if (top && bottom) rowStr += "█";
        else if (top && !bottom) rowStr += "▀";
        else if (!top && bottom) rowStr += "▄";
        else rowStr += " ";
      } else {
        // ANSIなしフォールバック（ダーク端末想定で明モジュールを白ブロック描画）
        if (!top && !bottom) rowStr += "█";
        else if (!top && bottom) rowStr += "▀";
        else if (top && !bottom) rowStr += "▄";
        else rowStr += " ";
      }
    }
    if (useAnsi) {
      lines.push(`${indent}\x1b[30;107m${rowStr}\x1b[0m`);
    } else {
      lines.push(`${indent}${rowStr}`);
    }
  }
  return lines.join("\n");
}

// CLI 直接実行: node dist/cli/qr.js "<url>" または printf '%s' "<url>" | node dist/cli/qr.js --stdin
const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(fileURLToPath(import.meta.url)) ===
      fs.realpathSync(process.argv[1])
    );
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
})();

if (isMain) {
  const cliArgs = process.argv.slice(2);
  let target = "";
  if (cliArgs.length === 0 || (cliArgs.length === 1 && cliArgs[0] === "--stdin")) {
    if (!process.stdin.isTTY) {
      try {
        target = fs.readFileSync(0, "utf-8").trim();
      } catch {
        target = "";
      }
    }
  } else {
    target = cliArgs.join(" ").trim();
  }

  if (!target) {
    console.error("Usage: node dist/cli/qr.js <text-or-url> (or pipe via stdin with --stdin)");
    process.exit(2);
  }
  try {
    process.stdout.write(`${renderQrToTerminal(target)}\n`);
  } catch (err) {
    console.error(`[qr] エラー: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
