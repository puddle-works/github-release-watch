/**
 * What is kept of a check, and what is new since the kept one.
 *
 * @module
 */
import { z } from "npm:zod@4";
import type { Found, Release, Tag } from "./read.ts";

/** What is kept of one check of one repository. */
export const SnapshotSchema = z.object({
  format: z.literal(1),
  id: z.number(),
  repo: z.string(),
  checkedAt: z.iso.datetime(),
  releases: z.array(
    z.object({ id: z.number(), tag: z.string(), publishedAt: z.string() }),
  ),
  tags: z.array(z.object({ name: z.string(), date: z.string().nullable() })),
  /** True for a list that was not read to its end. */
  partial: z.object({ releases: z.boolean(), tags: z.boolean() }),
});
/** One kept check. */
export type Snapshot = z.infer<typeof SnapshotSchema>;

/** What to keep of `found`. */
export function snapshotOf(found: Found, checkedAt: string): Snapshot {
  return {
    format: 1,
    id: found.id,
    repo: found.repo,
    checkedAt,
    releases: found.releases.map(({ id, tag, publishedAt }) => ({
      id,
      tag,
      publishedAt,
    })),
    tags: found.tags.map(({ name, date }) => ({ name, date })),
    partial: {
      releases: found.unread.releases !== null,
      tags: found.unread.tags !== null,
    },
  };
}

/** The oldest of these dates, in ms; Infinity when there is none. */
const oldest = (dates: Array<string | null>) =>
  dates.reduce((a, d) => d === null ? a : Math.min(a, Date.parse(d)), Infinity);

/**
 * The releases and tags in `found` that `before` lacks. When `before` was not
 * read to its end, one it lacks may only have been too old to be read then, so
 * it counts only if it is dated after the oldest one read, or was made after
 * that check. A new tag with a new release of the same name is left to the
 * release.
 */
export function newSince(
  before: Snapshot,
  found: Found,
): { releases: Release[]; tags: Tag[] } {
  const checked = Date.parse(before.checkedAt);
  const ids = new Set(before.releases.map((r) => r.id));
  const releaseFloor = before.partial.releases
    ? oldest(before.releases.map((r) => r.publishedAt))
    : -Infinity;
  const releases = found.releases.filter((r) =>
    !ids.has(r.id) &&
    (!before.partial.releases || Date.parse(r.publishedAt) > releaseFloor)
  );
  const names = new Set(before.tags.map((t) => t.name));
  const tagFloor = before.partial.tags
    ? oldest(before.tags.map((t) => t.date))
    : -Infinity;
  const released = new Set(releases.map((r) => r.tag));
  const after = (date: string | null, floor: number) =>
    date !== null && Date.parse(date) > floor;
  const tags = found.tags.filter((t) =>
    !names.has(t.name) && !released.has(t.name) &&
    (!before.partial.tags || after(t.date, tagFloor) ||
      after(t.taggedAt, checked))
  );
  return { releases, tags };
}
