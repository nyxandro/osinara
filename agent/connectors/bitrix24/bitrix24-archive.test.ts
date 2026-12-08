/**
 * A folder as zip archives for Bitrix24.
 *
 * Constructs covered:
 * - Every file lands in exactly one part, in the folder's order; a part stays within the limit unless one file
 *   fills it alone, and no part could have taken the next part's first file.
 * - A file that alone exceeds the limit is refused.
 * - A part unzips back into the same names and bytes, Cyrillic names included; an old file date is kept in range.
 */
import fc from "fast-check";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";

import { archivePartName, planArchiveParts, safeFileName, zipArchive } from "./bitrix24-archive.js";

const MB = 1024 * 1024;
const LIMIT = 1000;

function cost(file: { byteSize: number; path: string }): number {
  return file.byteSize + 128 + 2 * Buffer.byteLength(file.path);
}

describe("planning archive parts", () => {
  it("puts every file in exactly one part, in order, without a part that could have been joined", () => {
    const file = fc.record({ byteSize: fc.nat({ max: 700 }), path: fc.stringMatching(/^[a-z]{1,12}$/u) });
    fc.assert(fc.property(fc.array(file, { maxLength: 40 }), (files) => {
      const parts = planArchiveParts(files, LIMIT);

      expect(parts.flat()).toEqual(files);
      for (const part of parts) {
        expect(part.length).toBeGreaterThan(0);
        expect(part.reduce((sum, entry) => sum + cost(entry), 0)).toBeLessThanOrEqual(LIMIT);
      }
      for (let index = 0; index + 1 < parts.length; index += 1) {
        const used = parts[index]!.reduce((sum, entry) => sum + cost(entry), 0);
        expect(used + cost(parts[index + 1]![0]!)).toBeGreaterThan(LIMIT);
      }
    }));
  });

  it("sends a day of 12 MB as one archive and 120 MB as three", () => {
    const day = (count: number, size: number) => Array.from({ length: count }, (_, index) => ({ byteSize: size, path: `files/${index}.jpg` }));

    expect(planArchiveParts([{ byteSize: 300_000, path: "chat.txt" }, ...day(12, MB)])).toHaveLength(1);
    expect(planArchiveParts(day(12, 10 * MB))).toHaveLength(3);
  });

  it("refuses a file that alone is over the limit", () => {
    expect(() => planArchiveParts([{ byteSize: LIMIT, path: "big.bin" }], LIMIT)).toThrow("AGENT_BITRIX24_FILE_TOO_LARGE");
  });
});

describe("zipping a part", () => {
  it("unzips back into the same names and bytes", () => {
    const name = fc.stringMatching(/^[a-zа-яё0-9 _-]{1,10}(\/[a-zа-яё0-9 _-]{1,10})?\.(txt|jpg)$/u);
    fc.assert(fc.property(fc.uniqueArray(fc.record({ bytes: fc.uint8Array({ maxLength: 300 }), name }), { maxLength: 8, selector: (entry) => entry.name }), (entries) => {
      const zipped = zipArchive(entries.map((entry) => ({ ...entry, modifiedAt: new Date("2026-12-07T10:00:00Z") })));

      const unzipped = unzipSync(new Uint8Array(zipped));
      expect(Object.keys(unzipped).sort()).toEqual(entries.map((entry) => entry.name).sort());
      for (const entry of entries) expect(Buffer.from(unzipped[entry.name]!)).toEqual(Buffer.from(entry.bytes));
    }), { examples: [[[{ bytes: new Uint8Array([1, 2, 3]), name: "файлы/фото 1.jpg" }]]] });
  });

  it("keeps a file dated before 1980 and refuses a name the zip library cannot hold", () => {
    const zipped = zipArchive([{ bytes: new Uint8Array([7]), modifiedAt: new Date("1970-01-01T00:00:00Z"), name: "old.txt" }]);
    expect(Object.keys(unzipSync(new Uint8Array(zipped)))).toEqual(["old.txt"]);

    expect(() => zipArchive([{ bytes: new Uint8Array([7]), modifiedAt: new Date(), name: "__proto__" }]))
      .toThrow("AGENT_BITRIX24_FILE_NAME_UNSUPPORTED");
  });
});

describe("archive names", () => {
  it("numbers the parts only when there are several, and keeps names fit for a disk", () => {
    expect(archivePartName("Клиент 2026-12-07", 1, 1)).toBe("Клиент 2026-12-07.zip");
    expect(archivePartName("Клиент 2026-12-07", 2, 3)).toBe("Клиент 2026-12-07 (2 из 3).zip");
    expect(safeFileName("Альфа / клиент:\n 2026-12-07")).toBe("Альфа клиент 2026-12-07");
  });
});
