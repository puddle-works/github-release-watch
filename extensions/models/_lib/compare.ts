/**
 * What is kept of a check, and what is new since the kept one.
 *
 * @module
 */
import { z } from "npm:zod@4";
import type { Found, Release, Tag } from "./read.ts";

/** What is kept of one check of one repository; the lists are in GitHub's order. */
export const SnapshotSchema = z.object({
  format: z.literal(1),
  id: z.number(),
  repo: z.string(),
  checkedAt: z.iso.datetime(),
  releases: z.array(
    z.object({ id: z.number(), tag: z.string(), publishedAt: z.string() }),
  ),
  /** The number of a release seen outside that list: GitHub's own latest. */
  aside: z.number().nullable(),
  tags: z.array(z.object({
    name: z.string(),
    date: z.string().nullable(),
    taggedAt: z.string().nullable(),
  })),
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
    aside: found.aside?.id ?? null,
    tags: found.tags.map(({ name, date, taggedAt }) => ({
      name,
      date,
      taggedAt,
    })),
    partial: {
      releases: found.unread.releases !== null,
      tags: found.unread.tags !== null,
    },
  };
}

/**
 * The entries of `now` that `before` lacks. When `before` was not read to its
 * end, one it lacks may only have been further down than was read then. Dates
 * can't tell, since GitHub's order is not that of the dates it shows, but
 * places can: an entry above the last one read then was not there. Below that,
 * only one made after that check (`later`) is surely new. An entry that has
 * moved since (not `stayed`) marks no place.
 */
function unseen<T>(
  before: { keys: Array<string | number>; partial: boolean },
  now: { list: T[]; partial: boolean },
  key: (entry: T) => string | number,
  later: (entry: T) => boolean,
  stayed: (entry: T) => boolean = () => true,
): T[] {
  const seen = new Set(before.keys);
  if (!before.partial) return now.list.filter((e) => !seen.has(key(e)));
  const places = new Map(
    now.list.flatMap((e, i) => stayed(e) ? [[key(e), i] as const] : []),
  );
  const last = before.keys.findLast((k) => places.has(k));
  // With none of them left in a list that goes on, all of it is above them.
  const end = last !== undefined
    ? places.get(last)!
    : now.partial
    ? Infinity
    : -1;
  return now.list.filter((e, i) => !seen.has(key(e)) && (i < end || later(e)));
}

/**
 * The releases and tags in `found` that `before` lacks. A new tag with a new
 * release of the same name is left to the release.
 */
export function newSince(
  before: Snapshot,
  found: Found,
): { releases: Release[]; tags: Tag[] } {
  const later = (date: string | null) =>
    date !== null && Date.parse(date) > Date.parse(before.checkedAt);
  const { aside } = found;
  const releases = unseen(
    {
      keys: before.releases.map((r) => r.id),
      partial: before.partial.releases,
    },
    { list: found.releases, partial: found.unread.releases !== null },
    (r) => r.id,
    (r) => later(r.publishedAt),
  ).filter((r) => r.id !== before.aside);
  if (
    aside && aside.id !== before.aside &&
    (!before.partial.releases || later(aside.publishedAt)) &&
    !before.releases.some((r) => r.id === aside.id)
  ) releases.unshift(aside);
  const released = new Set(releases.map((r) => r.tag));
  const kept = new Map(before.tags.map((t) => [t.name, t]));
  const tags = unseen(
    { keys: before.tags.map((t) => t.name), partial: before.partial.tags },
    { list: found.tags, partial: found.unread.tags !== null },
    (t) => t.name,
    (t) => later(t.taggedAt),
    // GitHub places an annotated tag by when it was made, and a plain one by
    // its commit's date.
    (t) => {
      const was = kept.get(t.name);
      return was?.date === t.date && was.taggedAt === t.taggedAt;
    },
  ).filter((t) => !released.has(t.name));
  return { releases, tags };
}
