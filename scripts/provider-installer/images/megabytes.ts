/**
 * Download sizes as a person reads them.
 *
 * Exports:
 * - `formatMegabytes`: decimal megabytes without a fraction, the unit Docker and hosting panels use.
 */
const BYTES_PER_MEGABYTE = 1_000_000;

export function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / BYTES_PER_MEGABYTE)} МБ`;
}
