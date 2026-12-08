/**
 * A folder sent to Bitrix24 as zip archives (#597).
 *
 * Exports:
 * - `ARCHIVE_PART_MAX_BYTES`: how much one archive may carry, well under Bitrix's 100 MB for one upload.
 * - `planArchiveParts`: the folder's files split into parts, each within the limit, in the folder's order.
 * - `zipArchive`: one part's files as a zip, with paths relative to the folder.
 * - `archivePartName`: «{name}.zip», or «{name} (k из N).zip» when there are several parts.
 * - `safeFileName`: a title made fit for a file name.
 *
 * Key constructs:
 * - Each part is a whole zip of its own: a person opens any part without the others.
 * - A part is planned by the files' sizes plus their headers. Deflate can grow data that does not compress by a
 *   few hundred bytes per megabyte, so a part may pass the limit by that much; Bitrix's own limit is twice ours.
 */
import { type Zippable, zipSync } from "fflate";

import { AppError } from "../host/tools.js";

export const ARCHIVE_PART_MAX_BYTES = 50 * 1024 * 1024;
// A zip entry's local and central headers with the name written twice, and the archive's own end record.
const ENTRY_HEADER_BYTES = 128;
const DEFLATE_LEVEL = 6;
const ZIP_FIRST_YEAR = 1980;
const ZIP_LAST_YEAR = 2099;
const PROTOTYPE_NAME = "__proto__";
// Bitrix's file names: no path separators, no characters a disk refuses, no control characters.
const UNSAFE_NAME_CHARACTERS = /[\\/:*?"<>|\p{Cc}\p{Cf}]+/gu;

export interface ArchiveFile {
  readonly byteSize: number;
  readonly path: string;
}

function cost(file: ArchiveFile): number {
  return file.byteSize + ENTRY_HEADER_BYTES + 2 * Buffer.byteLength(file.path);
}

/** Fills each part in the folder's order; a file that alone exceeds the limit is refused. */
export function planArchiveParts<T extends ArchiveFile>(files: readonly T[], maxBytes = ARCHIVE_PART_MAX_BYTES): T[][] {
  const parts: T[][] = [];
  let current: T[] = [];
  let used = 0;
  for (const file of files) {
    const size = cost(file);
    if (size > maxBytes) {
      throw new AppError(
        "AGENT_BITRIX24_FILE_TOO_LARGE",
        `Файл «${file.path}» больше ${Math.floor(maxBytes / 1024 / 1024)} МБ — Битрикс24 не примет его одним сообщением. Сожмите или разделите его.`,
        { details: { byteSize: file.byteSize }, isExpectedRefusal: true },
      );
    }
    if (current.length > 0 && used + size > maxBytes) {
      parts.push(current);
      current = [];
      used = 0;
    }
    current.push(file);
    used += size;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

/** A zip entry's date can only be 1980–2099; a file's time outside that is shown at the nearest end. */
function zipDate(date: Date): Date {
  if (date.getFullYear() < ZIP_FIRST_YEAR) return new Date(ZIP_FIRST_YEAR, 0, 1);
  if (date.getFullYear() > ZIP_LAST_YEAR) return new Date(ZIP_LAST_YEAR, 11, 31);
  return date;
}

export function zipArchive(entries: readonly { readonly bytes: Uint8Array; readonly modifiedAt: Date; readonly name: string }[]): Buffer {
  const zippable: Zippable = {};
  for (const entry of entries) {
    // fflate keeps entries in a plain object, which takes this one name as its prototype and fails.
    if (entry.name === PROTOTYPE_NAME) {
      throw new AppError(
        "AGENT_BITRIX24_FILE_NAME_UNSUPPORTED",
        `Файл с именем «${PROTOTYPE_NAME}» нельзя положить в архив. Переименуйте его и повторите.`,
        { isExpectedRefusal: true },
      );
    }
    zippable[entry.name] = [entry.bytes, { mtime: zipDate(entry.modifiedAt) }];
  }
  return Buffer.from(zipSync(zippable, { level: DEFLATE_LEVEL }));
}

export function safeFileName(name: string): string {
  return name.replace(UNSAFE_NAME_CHARACTERS, " ").replace(/\s+/gu, " ").trim();
}

export function archivePartName(name: string, part: number, parts: number): string {
  return parts === 1 ? `${name}.zip` : `${name} (${part} из ${parts}).zip`;
}
