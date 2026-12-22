/**
 * Reads one repository's releases, tags and commits since with gh. It only
 * reads: GraphQL queries, and one REST GET for the commit count.
 *
 * @module
 */
import type { Gh, GhResult } from "./cli.ts";
import { clean } from "./text.ts";

/** One published release, as GitHub has it. */
export interface Release {
  /** GitHub's number for the release, which stays when its tag changes. */
  id: number;
  tag: string;
  name: string | null;
  publishedAt: string;
  prerelease: boolean;
  /** The commit its tag is on, or null when the tag is gone. */
  commit: string | null;
}

/** One tag, followed to its commit. */
export interface Tag {
  name: string;
  /** The commit it is on, or null when it is on something else. */
  commit: string | null;
  /** That commit's date. */
  date: string | null;
  /** When an annotated tag was made. */
  taggedAt: string | null;
}

/** What GitHub says about one repository now. */
export interface Found {
  status: "found";
  /** GitHub's number for the repository, which stays when it is renamed. */
  id: number;
  /** Its current owner/name. */
  repo: string;
  /** The default branch and its newest commit; null for an empty repository. */
  head: { branch: string; sha: string; date: string } | null;
  /** The releases read, in GitHub's order, which is not that of their dates. */
  releases: Release[];
  /** GitHub's own latest release, when it is not among those read. */
  aside: Release | null;
  /** The tags read, in GitHub's order, which is not that of their dates. */
  tags: Tag[];
  latest: { release: Release } | { tag: Tag } | null;
  latestFull: Release | null;
  commitsSince: number | null;
  /** How many were read and how many there are, when not all were read. */
  unread: { releases: Unread | null; tags: Unread | null };
}
/** A list that was not read to its end. */
export interface Unread {
  read: number;
  total: number;
}

/** A repository there is nothing to say about, and why. */
export interface NotRead {
  status: "not-found" | "unreadable";
  repo: string;
  /** GitHub's reason, for one that is unreadable. */
  reason: string;
}

/** The time limit of one run's gh calls together. */
export const LIMIT_MS = 7_000;
/** After this long, no further page of releases or tags is asked for. */
export const LAST_PAGE_MS = 3_000;
/** The most pages of 100 releases, and of 100 tags, one run reads. */
export const MAX_PAGES = 3;

const REPO = /^([A-Za-z0-9][A-Za-z0-9_-]{0,99})\/([A-Za-z0-9._-]{1,100})$/;

const RELEASE =
  "databaseId tagName name publishedAt isPrerelease isDraft tagCommit { oid }";
const COMMIT = "__typename oid ... on Commit { committedDate }";
const HEAD_FIELDS =
  "databaseId nameWithOwner defaultBranchRef { name target { oid ... on Commit { committedDate } } }";

const query = (fields: string) =>
  `query($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) { ${fields} } }`;

const RELEASES = query(
  `${HEAD_FIELDS} latestRelease { ${RELEASE} } releases(first: 100, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) { totalCount pageInfo { hasNextPage endCursor } nodes { ${RELEASE} } }`,
);
const TAGS = query(
  `refs(refPrefix: "refs/tags/", first: 100, after: $after, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) { totalCount pageInfo { hasNextPage endCursor } nodes { name target { ${COMMIT} ... on Tag { tagger { date } target { ${COMMIT} ... on Tag { target { ${COMMIT} } } } } } } }`,
);

interface Page<T> {
  totalCount: number;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: T[];
}
interface ReleaseNode {
  databaseId: number;
  tagName: string;
  name: string | null;
  publishedAt: string | null;
  isPrerelease: boolean;
  isDraft: boolean;
  tagCommit: { oid: string } | null;
}
interface TargetNode {
  __typename: string;
  oid: string;
  committedDate?: string;
  tagger?: { date: string | null } | null;
  target?: TargetNode;
}
interface TagNode {
  name: string;
  target: TargetNode | null;
}
interface RepositoryNode {
  databaseId: number;
  nameWithOwner: string;
  defaultBranchRef:
    | { name: string; target: { oid: string; committedDate: string } }
    | null;
  latestRelease: ReleaseNode | null;
  releases: Page<ReleaseNode>;
  refs: Page<TagNode>;
}

/** Thrown inside a read when GitHub says there is no such repository to read. */
class Unavailable extends Error {
  constructor(readonly status: NotRead["status"], message: string) {
    super(message);
  }
}

/** What gh said when it failed. */
function said(r: GhResult): string {
  return clean(r.stderr || r.stdout, 300) ||
    `gh stopped with exit code ${r.code}`;
}

/** Calls gh within what is left of the run's time. */
function timed(gh: Gh, now: () => number) {
  const start = now();
  const late = () =>
    new Error(
      `GitHub did not answer within ${
        LIMIT_MS / 1000
      } seconds, so nothing was checked. Try again.`,
    );
  return {
    elapsed: () => now() - start,
    call: async (args: string[]): Promise<GhResult> => {
      const left = LIMIT_MS - (now() - start);
      if (left <= 0) throw late();
      const r = await gh(["api", ...args], left);
      if (r.timedOut) throw late();
      return r;
    },
  };
}
type Timed = ReturnType<typeof timed>;

/** Runs one query over the repository. */
async function ask(
  t: Timed,
  text: string,
  owner: string,
  name: string,
  after: string | null,
): Promise<RepositoryNode> {
  // -f, not -F: the values stay strings whatever they look like.
  const r = await t.call([
    "graphql",
    "-f",
    `query=${text}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
    ...(after === null ? [] : ["-f", `after=${after}`]),
  ]);
  let body: {
    data?: { repository?: RepositoryNode | null } | null;
    errors?: Array<{ type?: string; message?: string }>;
  } | null = null;
  try {
    body = JSON.parse(r.stdout);
  } catch {
    // Not JSON: say what gh said, below.
  }
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const messages = clean(
    errors.map((e) => e.message ?? e.type ?? "").filter(Boolean).join("; "),
    300,
  );
  if (errors.some((e) => e.type === "NOT_FOUND")) {
    throw new Unavailable("not-found", messages);
  }
  if (errors.some((e) => e.type === "FORBIDDEN")) {
    throw new Unavailable("unreadable", messages);
  }
  if (r.code !== 0 || errors.length > 0) {
    throw new Error(
      `gh could not read ${owner}/${name}: ${messages || said(r)}`,
    );
  }
  const repository = body?.data?.repository;
  if (!repository) {
    throw new Error(
      `gh could not read ${owner}/${name}: its answer was not JSON with a repository in it`,
    );
  }
  return repository;
}

/** Reads one list to its end, or to the page or time limit. */
async function pages<T>(
  t: Timed,
  read: (after: string | null) => Promise<Page<T>>,
): Promise<{ nodes: T[]; unread: Unread | null }> {
  const nodes: T[] = [];
  let after: string | null = null;
  for (let n = 1;; n++) {
    const page: Page<T> = await read(after);
    nodes.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) return { nodes, unread: null };
    if (n === MAX_PAGES || t.elapsed() >= LAST_PAGE_MS) {
      return { nodes, unread: { read: nodes.length, total: page.totalCount } };
    }
    after = page.pageInfo.endCursor;
  }
}

/** A release that is published, or null for a draft. */
function published(n: ReleaseNode | null): Release | null {
  if (!n || n.isDraft || !n.publishedAt) return null;
  return {
    id: n.databaseId,
    tag: n.tagName,
    name: n.name || null,
    publishedAt: n.publishedAt,
    prerelease: n.isPrerelease,
    commit: n.tagCommit?.oid ?? null,
  };
}

/** A tag followed through annotated tags to its commit. */
function followed(n: TagNode): Tag {
  let target = n.target ?? undefined;
  const taggedAt = target?.tagger?.date ?? null;
  while (target?.__typename === "Tag") target = target.target;
  const onCommit = target?.__typename === "Commit";
  return {
    name: n.name,
    commit: onCommit ? target!.oid : null,
    date: onCommit ? target!.committedDate ?? null : null,
    taggedAt,
  };
}

const time = (date: string | null) =>
  date === null ? -Infinity : Date.parse(date);
const versions = new Intl.Collator("en", { numeric: true });

/** The one with the newest published date, or null for none. */
function newest(releases: Release[]): Release | null {
  return releases.reduce<Release | null>(
    (best, r) =>
      !best || time(r.publishedAt) > time(best.publishedAt) ? r : best,
    null,
  );
}

/** The tag on the newest commit; tags on one commit go by version order. */
function newestTag(tags: Tag[]): Tag | null {
  return tags.reduce<Tag | null>((best, t) => {
    if (!best) return t;
    const [a, b] = [time(t.date), time(best.date)];
    return a > b || (a === b && versions.compare(t.name, best.name) > 0)
      ? t
      : best;
  }, null);
}

/** How many commits `head` has that `base` lacks, or null when GitHub can't say. */
async function countSince(
  t: Timed,
  repo: string,
  base: string | null,
  head: string,
): Promise<number | null> {
  if (base === null) return null;
  if (base === head) return 0;
  // Page 2 of 1: the count without the first page's file list.
  const r = await t.call([
    `repos/${repo}/compare/${base}...${head}?per_page=1&page=2`,
  ]);
  if (r.code !== 0) {
    // 404: the commit is gone, or the two share no history.
    if (/\(HTTP 404\)/.test(r.stderr)) return null;
    throw new Error(`gh could not count the commits of ${repo}: ${said(r)}`);
  }
  let count: unknown;
  try {
    // Not total_commits, which GitHub stops at 10000.
    count = JSON.parse(r.stdout).ahead_by;
  } catch {
    throw new Error(`gh could not count the commits of ${repo}: ${said(r)}`);
  }
  return typeof count === "number" ? count : null;
}

/** Reads what GitHub has for `text`, an owner/name, with `gh`. */
export async function readRepository(
  text: string,
  gh: Gh,
  now: () => number = Date.now,
): Promise<Found | NotRead> {
  const m = text.match(REPO);
  if (!m || m[2] === "." || m[2] === "..") {
    throw new Error(
      `repo must be a GitHub owner/name, like octocat/hello-world, not ${
        JSON.stringify(text)
      }`,
    );
  }
  const [, owner, name] = m;
  const t = timed(gh, now);
  let about: RepositoryNode | undefined;
  try {
    const [releaseList, tagList] = await Promise.all([
      pages(t, async (after) => {
        const r = await ask(t, RELEASES, owner, name, after);
        about ??= r;
        return r.releases;
      }),
      pages(t, async (after) => (await ask(t, TAGS, owner, name, after)).refs),
    ]);
    const { databaseId, nameWithOwner, defaultBranchRef, latestRelease } =
      about!;
    const releases = releaseList.nodes.map(published).filter((r) => r !== null);
    const tags = tagList.nodes.map(followed);
    const head = defaultBranchRef && {
      branch: defaultBranchRef.name,
      sha: defaultBranchRef.target.oid,
      date: defaultBranchRef.target.committedDate,
    };
    const githubs = published(latestRelease);
    const aside = releases.some((r) => r.id === githubs?.id) ? null : githubs;
    const all = aside ? [...releases, aside] : releases;
    const release = newest(all);
    const tag = release ? null : newestTag(tags);
    const latest = release ? { release } : tag ? { tag } : null;
    return {
      status: "found",
      id: databaseId,
      repo: nameWithOwner,
      head,
      releases,
      aside,
      tags,
      latest,
      latestFull: newest(all.filter((r) => !r.prerelease)),
      commitsSince: latest && head
        ? await countSince(
          t,
          nameWithOwner,
          (release ?? tag)!.commit,
          head.sha,
        )
        : null,
      unread: { releases: releaseList.unread, tags: tagList.unread },
    };
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    return {
      status: error.status,
      repo: `${owner}/${name}`,
      reason: error.message,
    };
  }
}
