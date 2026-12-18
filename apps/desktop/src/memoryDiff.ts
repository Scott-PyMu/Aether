/** 记忆编辑器与对话流确认卡共用的逐行 Diff（LCS）。 */

export interface MemoryDiffLine {
  kind: "added" | "removed" | "same";
  text: string;
}

export function memoryDiffLines(before: string, after: string): MemoryDiffLine[] {
  const left = before.split("\n");
  const right = after.split("\n");
  const table: number[][] = Array.from({ length: left.length + 1 }, () =>
    Array<number>(right.length + 1).fill(0),
  );
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      table[i]![j] =
        left[i] === right[j]
          ? (table[i + 1]![j + 1] ?? 0) + 1
          : Math.max(table[i + 1]![j] ?? 0, table[i]![j + 1] ?? 0);
    }
  }
  const lines: MemoryDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      lines.push({ kind: "same", text: left[i]! });
      i += 1;
      j += 1;
    } else if ((table[i + 1]![j] ?? 0) >= (table[i]![j + 1] ?? 0)) {
      lines.push({ kind: "removed", text: left[i]! });
      i += 1;
    } else {
      lines.push({ kind: "added", text: right[j]! });
      j += 1;
    }
  }
  while (i < left.length) {
    lines.push({ kind: "removed", text: left[i]! });
    i += 1;
  }
  while (j < right.length) {
    lines.push({ kind: "added", text: right[j]! });
    j += 1;
  }
  return lines;
}
