/**
 * Tests of what github-release-watch reads, compares and answers, with a fake
 * gh and an in-memory store. They go through the model method, as swamp does.
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertMatch,
  assertNotMatch,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import type { Gh, GhResult } from "./_lib/cli.ts";
import {
  behaviour,
  model,
  type Report,
  ResultSchema,
  runWith,
} from "./github_release_watch.ts";

// ---- A fake GitHub -------------------------------------------------------

interface FakeRelease {
  id: number;
  tag: string;
  name?: string | null;
  published?: string | null;
  prerelease?: boolean;
  draft?: boolean;
  commit?: string | null;
}
interface FakeTag {
  name: string;
  /** The commit's date; null for a tag on something that isn't a commit. */
  date: string | null;
  commit?: string;
  kind?: "light" | "annotated" | "nested";
  tagged?: string;
}
interface Fake {
  id?: number;
  repo?: string;
  branch?: string | null;
  headDate?: string;
  releases?: FakeRelease[];
  tags?: FakeTag[];
  /** GitHub's own "Latest" release, when it is not among `releases`. */
  latest?: FakeRelease;
  /** What the compare call answers. */
  compare?: Partial<GhResult> | { ahead_by: number; total_commits: number };
  /** A failure for every GraphQL call. */
  fail?: Partial<GhResult>;
  /** How long each call takes, in ms of the fake clock. */
  slow?: number;
}

const sha = (n: number) => n.toString(16).padStart(40, "0");
const HEAD = sha(0xfff);
const PAGE = 100;

const releaseNode = (r: FakeRelease) => ({
  databaseId: r.id,
  tagName: r.tag,
  name: r.name === undefined ? r.tag : r.name,
  publishedAt: r.published === undefined ? "2026-10-30T12:00:00Z" : r.published,
  isPrerelease: r.prerelease ?? false,
  isDraft: r.draft ?? false,
  tagCommit: r.commit === null ? null : { oid: r.commit ?? sha(r.id) },
});

function tagNode(t: FakeTag, i: number) {
  const oid = t.commit ?? sha(1000 + i);
  const commit = t.date === null
    ? { __typename: "Tree", oid }
    : { __typename: "Commit", oid, committedDate: t.date };
  const annotated = (target: unknown) => ({
    __typename: "Tag",
    oid: sha(5000 + i),
    tagger: { date: t.tagged ?? t.date },
    target,
  });
  const kind = t.kind ?? "light";
  return {
    name: t.name,
    target: kind === "light"
      ? commit
      : kind === "annotated"
      ? annotated(commit)
      : annotated(annotated(commit)),
  };
}

const ok = (body: unknown): GhResult => ({
  code: 0,
  stdout: JSON.stringify(body),
  stderr: "",
  timedOut: false,
});

function page<T>(all: T[], args: string[]) {
  const after = args.find((a) => a.startsWith("after="))?.slice(6);
  const from = after ? Number(after) : 0;
  return {
    totalCount: all.length,
    pageInfo: {
      hasNextPage: from + PAGE < all.length,
      endCursor: String(from + PAGE),
    },
    nodes: all.slice(from, from + PAGE),
  };
}

function fakeGh(fake: Fake) {
  const calls: string[][] = [];
  const clock = { ms: 0 };
  let busyUntil = 0;
  const gh: Gh = async (args, timeoutMs) => {
    calls.push(args);
    const start = clock.ms;
    const took = fake.slow ?? 0;
    // Calls made at once overlap; each ends `took` after it started.
    busyUntil = Math.max(busyUntil, start + Math.min(took, timeoutMs));
    const end = busyUntil;
    await Promise.resolve();
    clock.ms = Math.max(clock.ms, end);
    if (took > timeoutMs) {
      return { code: null, stdout: "", stderr: "", timedOut: true };
    }
    if (args[1] !== "graphql") {
      const c = fake.compare ?? { ahead_by: 5, total_commits: 5 };
      return "ahead_by" in c ? ok({ ...c, status: "ahead" }) : {
        code: 1,
        stdout: "",
        stderr: "",
        timedOut: false,
        ...c,
      };
    }
    if (fake.fail) {
      return {
        code: 1,
        stdout: "",
        stderr: "",
        timedOut: false,
        ...fake.fail,
      };
    }
    const query = args.find((a) => a.startsWith("query="))!;
    const releases = (fake.releases ?? []).map(releaseNode);
    const tags = (fake.tags ?? []).map(tagNode);
    return ok({
      data: {
        repository: {
          databaseId: fake.id ?? 42,
          nameWithOwner: fake.repo ?? "acme/widgets",
          defaultBranchRef: fake.branch === null ? null : {
            name: fake.branch ?? "main",
            target: {
              oid: HEAD,
              committedDate: fake.headDate ?? "2026-12-20T15:47:32Z",
            },
          },
          ...(query.includes("releases(")
            ? {
              latestRelease: fake.latest ? releaseNode(fake.latest) : null,
              releases: page(releases, args),
            }
            : { refs: page(tags, args) }),
        },
      },
    });
  };
  return { gh, calls, clock };
}

// ---- A run through the model method, with a store kept between runs ------

class Store {
  files = new Map<string, Uint8Array>();
  logs: string[] = [];
  results: Array<Record<string, unknown>> = [];
  failResult = false;
}

async function check(
  fake: Fake,
  store = new Store(),
  repo = "acme/widgets",
): Promise<{ item: Report; text: string; calls: string[][]; handles: number }> {
  const { gh, calls, clock } = fakeGh(fake);
  const real = behaviour.run;
  behaviour.run = (args) => runWith(args, gh, () => clock.ms).then((c) => [c]);
  try {
    const out = await model.methods.run.execute({ repo }, {
      globalArgs: {},
      writeResource: (_spec, name, data) => {
        if (store.failResult) return Promise.reject(new Error("disk full"));
        store.results.push(data);
        return Promise.resolve({ name });
      },
      logger: {
        info: (message, values) =>
          store.logs.push(`${message} ${JSON.stringify(values)}`),
      },
      modelType: "t",
      modelId: "m",
      createFileWriter: (_spec, name) => ({
        writeText: (text) => {
          store.files.set(name, new TextEncoder().encode(text));
          return Promise.resolve({ name });
        },
      }),
      dataRepository: {
        getContent: (_type, _id, name) =>
          Promise.resolve(store.files.get(name) ?? null),
      },
    });
    const result = ResultSchema.parse(store.results.at(-1));
    assertEquals(result.items.length, 1);
    return {
      item: result.items[0],
      text: result.items[0].text,
      calls,
      handles: out.dataHandles.length,
    };
  } finally {
    behaviour.run = real;
  }
}

const R1: FakeRelease = {
  id: 1,
  tag: "v1.0.0",
  published: "2026-10-30T12:57:41Z",
};
const T1: FakeTag = { name: "v1.0.0", date: "2026-10-30T10:00:00Z" };

// ---- AC1: the latest release or tag, and the commits since ---------------

Deno.test("AC1: answers the latest release's tag and date and the commits since", async () => {
  const { item, text, calls } = await check({
    releases: [R1],
    tags: [T1],
    compare: { ahead_by: 12, total_commits: 12 },
  });
  assertStringIncludes(
    text,
    "acme/widgets: the latest release is v1.0.0, published 2026-10-30.",
  );
  assertStringIncludes(
    text,
    "12 commits on main since; the latest is from 2026-12-20.",
  );
  assertEquals(item.status, "found");
  assertEquals(item.latest?.kind, "release");
  assertEquals(item.commitsSince, 12);
  assertEquals(
    calls.at(-1)?.[1],
    `repos/acme/widgets/compare/${sha(1)}...${HEAD}?per_page=1&page=2`,
  );
});

Deno.test("AC1: one commit and no commits read naturally", async () => {
  const one = await check({
    releases: [R1],
    compare: { ahead_by: 1, total_commits: 1 },
  });
  assertStringIncludes(one.text, "1 commit on main since;");
  const none = await check({ releases: [{ ...R1, commit: HEAD }] });
  assertStringIncludes(none.text, "No commits on main since;");
  assertEquals(none.item.commitsSince, 0);
});

Deno.test("AC1: a release's name is shown when it differs from the tag, and always kept", async () => {
  const named = await check({
    releases: [{ ...R1, name: "@acme/widgets 1.0.0" }],
  });
  assertStringIncludes(
    named.text,
    'the latest release is v1.0.0 ("@acme/widgets 1.0.0"), published 2026-10-30.',
  );
  const same = await check({ releases: [R1] });
  assertStringIncludes(same.text, "is v1.0.0, published");
  assertEquals(same.item.latest?.name, "v1.0.0");
  const unnamed = await check({ releases: [{ ...R1, name: null }] });
  assertStringIncludes(unnamed.text, "is v1.0.0, published");
  assertEquals(unnamed.item.latest?.name, null);
});

Deno.test("AC1: the newest published release wins, whatever order they were made in", async () => {
  const { text } = await check({
    releases: [
      { id: 3, tag: "v2.0.0", published: "2026-11-01T00:00:00Z" },
      { id: 2, tag: "v1.9.9", published: "2026-11-05T00:00:00Z" },
    ],
  });
  assertStringIncludes(text, "the latest release is v1.9.9");
});

Deno.test("AC1: a newest prerelease is marked, with the latest full release named", async () => {
  const { item, text } = await check({
    releases: [
      {
        id: 2,
        tag: "v2.0.0-rc.1",
        published: "2026-11-05T00:00:00Z",
        prerelease: true,
      },
      R1,
    ],
  });
  assertStringIncludes(
    text,
    "the latest release is v2.0.0-rc.1, published 2026-11-05 (a prerelease).",
  );
  assertStringIncludes(
    text,
    "The latest full release is v1.0.0, published 2026-10-30.",
  );
  assertEquals(item.latest?.prerelease, true);
  assertEquals(item.latestFull?.tag, "v1.0.0");
});

Deno.test("AC1: only prereleases says there is no full release", async () => {
  const { text } = await check({ releases: [{ ...R1, prerelease: true }] });
  assertStringIncludes(text, "There is no full release yet.");
});

Deno.test("AC1: a full release older than the pages read is taken from GitHub's Latest", async () => {
  const { item } = await check({
    releases: [{ ...R1, id: 9, tag: "v2-rc", prerelease: true }],
    latest: { id: 1, tag: "v1", published: "2020-01-01T00:00:00Z" },
  });
  assertEquals(item.latestFull?.tag, "v1");
});

Deno.test("AC1: a draft release is never the latest", async () => {
  const { text } = await check({
    releases: [{ id: 5, tag: "v9", draft: true, published: null }, R1],
  });
  assertStringIncludes(text, "the latest release is v1.0.0");
  assertNotMatch(text, /v9/);
});

Deno.test("AC1: with no releases, the latest tag and its commit's date", async () => {
  for (const kind of ["light", "annotated", "nested"] as const) {
    const { item, text, calls } = await check({
      tags: [
        { name: "docs", date: null },
        { name: "v0.1", date: "2026-08-01T00:00:00Z", kind },
        { name: "v0.2", date: "2026-09-01T00:00:00Z", kind, commit: sha(7) },
      ],
      compare: { ahead_by: 3, total_commits: 3 },
    });
    assertStringIncludes(
      text,
      "acme/widgets: no releases; the latest tag is v0.2, on a commit from 2026-09-01.",
      kind,
    );
    assertStringIncludes(text, "3 commits on main since;");
    assertEquals(item.latest?.kind, "tag");
    assertStringIncludes(calls.at(-1)![1], `${sha(7)}...${HEAD}`);
  }
});

Deno.test("AC1: tags on one commit are told apart by version order", async () => {
  const date = "2026-09-01T00:00:00Z";
  const { item } = await check({
    tags: [{ name: "v1.9", date }, { name: "v1.10", date }, {
      name: "v1.2",
      date,
    }],
  });
  assertEquals(item.latest?.tag, "v1.10");
});

Deno.test("AC1: a tag that is on no commit is still answered, with no date or count", async () => {
  const { item, text } = await check({ tags: [{ name: "tree", date: null }] });
  assertStringIncludes(
    text,
    "the latest tag is tree, which is not on a commit.",
  );
  assertStringIncludes(text, "Commits on main since can't be counted;");
  assertEquals(item.commitsSince, null);
});

Deno.test("AC1: the count is ahead_by, which is not capped as total_commits is", async () => {
  const { item } = await check({
    releases: [R1],
    compare: { ahead_by: 22499, total_commits: 10000 },
  });
  assertEquals(item.commitsSince, 22499);
});

Deno.test("AC1: a release whose commit is gone or shares no history can't be counted", async () => {
  const gone = await check({ releases: [{ ...R1, commit: null }] });
  assertStringIncludes(gone.text, "Commits on main since can't be counted;");
  assertStringIncludes(gone.text, "the latest is from 2026-12-20.");
  const unrelated = await check({
    releases: [R1],
    compare: {
      stdout: '{"message":"No common ancestor","status":"404"}',
      stderr: "gh: No common ancestor (HTTP 404)",
    },
  });
  assertEquals(unrelated.item.commitsSince, null);
});

Deno.test("AC1: another default branch is named", async () => {
  const { text } = await check({ releases: [R1], branch: "trunk" });
  assertStringIncludes(text, "commits on trunk since");
});

// ---- AC2: no releases and no tags ----------------------------------------

Deno.test("AC2: no releases and no tags says so with the latest commit's date", async () => {
  const { item, text, calls } = await check({});
  assertEquals(
    text.split("\n")[0],
    "No releases or tags yet. The latest commit on main of acme/widgets is from 2026-12-20.",
  );
  assertEquals(item.latest, null);
  assertEquals(calls.length, 2, "nothing to compare, so no compare call");
});

Deno.test("AC2: an empty repository has no commits", async () => {
  const { text } = await check({ branch: null });
  assertEquals(
    text.split("\n")[0],
    "No releases or tags yet. acme/widgets has no commits.",
  );
});

// ---- AC3: what is new since the previous check ---------------------------

Deno.test("AC3: the first check says there is nothing to compare with, and is kept", async () => {
  const store = new Store();
  const { item, text, handles } = await check({ releases: [R1] }, store);
  assertStringIncludes(
    text,
    "This is the first check of this repository, so there is nothing to compare with yet.",
  );
  assertEquals(item.previousCheckAt, null);
  assertEquals([...store.files.keys()], ["snapshot-42"]);
  assertEquals(handles, 2);
});

Deno.test("AC3: a second check lists the releases and tags since the first", async () => {
  const store = new Store();
  await check({ releases: [R1], tags: [T1] }, store);
  const { item, text } = await check({
    releases: [
      { id: 2, tag: "v1.1.0", published: "2026-11-02T00:00:00Z" },
      R1,
    ],
    tags: [
      { name: "v1.1.0", date: "2026-11-02T00:00:00Z" },
      { name: "nightly", date: "2026-11-03T00:00:00Z" },
      T1,
    ],
  }, store);
  assertMatch(
    text,
    /New since the last check \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\):\n- release v1\.1\.0, published 2026-11-02\n- tag nightly, on a commit from 2026-11-03$/,
  );
  assertEquals(item.newReleases.map((r) => r.tag), ["v1.1.0"]);
  assertEquals(item.newTags.map((t) => t.tag), ["nightly"]);
  assert(item.previousCheckAt);
});

Deno.test("AC3: a check with nothing new says so", async () => {
  const store = new Store();
  await check({ releases: [R1], tags: [T1] }, store);
  const { text } = await check({ releases: [R1], tags: [T1] }, store);
  assertMatch(text, /\nNothing new since the last check \(.* UTC\)\.$/);
});

Deno.test("AC3: a first release after a check that found none is new", async () => {
  const store = new Store();
  await check({}, store);
  const { text } = await check({ releases: [R1] }, store);
  assertStringIncludes(text, "- release v1.0.0, published 2026-10-30");
});

Deno.test("AC3: a draft published in between is new, a tag that moved is not", async () => {
  const store = new Store();
  await check({
    releases: [{ ...R1, draft: true, published: null }],
    tags: [T1],
  }, store);
  const { item } = await check({
    releases: [R1],
    tags: [{ ...T1, date: "2026-12-01T00:00:00Z" }],
  }, store);
  assertEquals(item.newReleases.map((r) => r.tag), ["v1.0.0"]);
  assertEquals(item.newTags, []);
});

Deno.test("AC3: at most 20 new entries are listed, and all are in the result", async () => {
  const store = new Store();
  await check({}, store);
  const tags = Array.from({ length: 25 }, (_, i) => ({
    name: `t${i}`,
    date: "2026-11-01T00:00:00Z",
  }));
  const { item, text } = await check({ tags }, store);
  assertEquals(text.match(/^- tag /gm)?.length, 20);
  assert(text.endsWith("\n… and 5 more"));
  assertEquals(item.newTags.length, 25);
});

const many = (n: number, from = 0): FakeRelease[] =>
  Array.from({ length: n }, (_, i) => {
    const k = n - i + from;
    return {
      id: k,
      tag: `r${k}`,
      published: new Date(Date.UTC(2020, 0, 1) + k * 86_400_000).toISOString(),
    };
  });

Deno.test("AC3: only the newest 300 are read, and the answer says so", async () => {
  const { item, text, calls } = await check({ releases: many(450) });
  assertEquals(item.partial, { releases: true, tags: false });
  assertStringIncludes(text, "Only the newest 300 of 450 releases were read.");
  assertEquals(
    calls.filter((c) => c.some((a) => a.includes("releases("))).length,
    3,
  );
});

Deno.test("AC3: an old release that slides into a partial list is not new", async () => {
  const store = new Store();
  await check({ releases: many(450) }, store);
  // The newest is deleted, so r150 (never seen) is now among the newest 300.
  const { item } = await check({
    releases: [
      { id: 999, tag: "fresh", published: "2026-12-01T00:00:00Z" },
      ...many(450).slice(2),
    ],
  }, store);
  assertEquals(item.newReleases.map((r) => r.tag), ["fresh"]);
});

// GitHub's lists are not in the order of the dates they show, so an entry
// further down can be newer than ones above it.
const jumbled = (i: number) =>
  new Date(Date.UTC(2026, 0, 1) - ((i * 37) % 250) * 86_400_000).toISOString();

Deno.test("AC3: old entries left unread by a short check are not new in a longer one", async () => {
  const tags = Array.from(
    { length: 250 },
    (_, i) => ({ name: `t${i}`, date: jumbled(i) }),
  );
  const releases = Array.from(
    { length: 250 },
    (_, i) => ({ id: i + 1, tag: `r${i}`, published: jumbled(i) }),
  );
  for (const lists of [{ tags }, { releases }, { tags, releases }]) {
    const store = new Store();
    const short = await check({ ...lists, slow: 3_100 }, store);
    assert(short.item.partial.tags || short.item.partial.releases);
    const long = await check(lists, store);
    assertEquals(long.item.partial, { releases: false, tags: false });
    assertEquals(long.item.newTags, []);
    assertEquals(long.item.newReleases, []);
  }
});

Deno.test("AC3: after a short check, one that is new is still found, whatever its date", async () => {
  const tags = Array.from(
    { length: 250 },
    (_, i) => ({ name: `t${i}`, date: jumbled(i) }),
  );
  const store = new Store();
  await check({ tags, slow: 3_100 }, store);
  const added = { name: "added", date: "2001-01-01T00:00:00Z" };
  const { item } = await check({
    tags: [...tags.slice(0, 40), added, ...tags.slice(40)],
  }, store);
  assertEquals(item.newTags.map((t) => t.tag), ["added"]);
});

Deno.test("AC3: after a short check, more new tags than are read are all new", async () => {
  const old = Array.from(
    { length: 150 },
    (_, i) => ({ name: `t${i}`, date: jumbled(i) }),
  );
  const store = new Store();
  await check({ tags: old, slow: 3_100 }, store);
  const added = Array.from(
    { length: 320 },
    (_, i) => ({ name: `n${i}`, date: "2026-12-01T00:00:00Z" }),
  );
  const { item } = await check({ tags: [...added, ...old] }, store);
  assertEquals(item.newTags.length, 300);
});

Deno.test("AC3: a moved tag at the end of a short check hides nothing new", async () => {
  const tags = Array.from(
    { length: 400 },
    (_, i) => ({ name: `t${i}`, date: jumbled(i) }),
  );
  const store = new Store();
  await check({ tags }, store);
  // t299 was the last tag read; it now stands first, on a newer commit.
  const moved = { name: "t299", date: "2026-12-01T00:00:00Z" };
  const added = { name: "added", date: "2026-11-01T00:00:00Z" };
  const { item } = await check({
    tags: [moved, added, ...tags.filter((t) => t.name !== "t299")],
  }, store);
  assertEquals(item.newTags.map((t) => t.tag), ["added"]);
});

Deno.test("AC3: a moved tag at the end of a short check makes nothing old new", async () => {
  const tags = Array.from(
    { length: 400 },
    (_, i) => ({ name: `t${i}`, date: jumbled(i) }),
  );
  const store = new Store();
  const short = await check({ tags, slow: 3_100 }, store);
  assert(short.item.partial.tags);
  // t99 was the last tag read; it now stands further down, on an older commit.
  const rest = tags.filter((t) => t.name !== "t99");
  const moved = { name: "t99", date: "2001-01-01T00:00:00Z" };
  const { item } = await check({
    tags: [...rest.slice(0, 250), moved, ...rest.slice(250)],
  }, store);
  assertEquals(item.newTags, []);
});

// GitHub places an annotated tag by when it was made, so one made again on the
// same commit moves although its commit's date stays.
Deno.test("AC3: an annotated tag made again on the same commit marks no place", async () => {
  const tags: FakeTag[] = Array.from(
    { length: 400 },
    (_, i) => ({ name: `t${i}`, date: jumbled(i) }),
  );
  const annotated = (i: number, tagged: string): FakeTag => ({
    name: `t${i}`,
    date: jumbled(i),
    kind: "annotated",
    tagged,
  });

  // t299 was the last tag read; made again, it stands first.
  tags[299] = annotated(299, "2025-06-01T00:00:00Z");
  const up = new Store();
  await check({ tags }, up);
  const added = { name: "added", date: "2026-11-01T00:00:00Z" };
  const hidden = await check({
    tags: [
      annotated(299, "2026-12-01T00:00:00Z"),
      added,
      ...tags.filter((t) => t.name !== "t299"),
    ],
  }, up);
  assertEquals(hidden.item.newTags.map((t) => t.tag), ["added"]);

  // t99 was the last tag read; now a plain tag, it stands further down.
  tags[99] = annotated(99, "2025-12-01T00:00:00Z");
  const down = new Store();
  const short = await check({ tags, slow: 3_100 }, down);
  assert(short.item.partial.tags);
  const rest = tags.filter((t) => t.name !== "t99");
  const old = await check({
    tags: [
      ...rest.slice(0, 250),
      { name: "t99", date: jumbled(99) },
      ...rest.slice(250),
    ],
  }, down);
  assertEquals(old.item.newTags, []);
});

Deno.test("AC3: after a full check, a release only GitHub's Latest shows is new, whatever this computer's clock says", async () => {
  const store = new Store();
  await check({ releases: [R1] }, store);
  // Published after that check, but dated before this computer's time.
  const late = { id: 9_999, tag: "late", published: "2026-11-30T00:00:00Z" };
  const { item } = await check({ releases: many(450), latest: late }, store);
  assert(item.newReleases.some((r) => r.tag === "late"));
});

Deno.test("AC3: a release published last but made too long ago to be read is the latest, and new once", async () => {
  const store = new Store();
  await check({ releases: many(450) }, store);
  const late = { id: 9_999, tag: "late", published: "2099-01-01T00:00:00Z" };
  const { item } = await check({ releases: many(450), latest: late }, store);
  assertEquals(item.latest?.tag, "late");
  assertEquals(item.newReleases.map((r) => r.tag), ["late"]);
  // Kept as seen, so it is not new again even with the clock it was given.
  const again = await check({ releases: many(450), latest: late }, store);
  assertEquals(again.item.newReleases, []);
});

Deno.test("AC3: a tag made after a partial check is new even on an old commit", async () => {
  const store = new Store();
  const tags = Array.from({ length: 350 }, (_, i) => ({
    name: `t${i}`,
    date: new Date(Date.UTC(2026, 0, 1) - i * 86_400_000).toISOString(),
  }));
  await check({ tags }, store);
  const { item } = await check({
    tags: [
      {
        name: "late",
        date: "2001-01-01T00:00:00Z",
        kind: "annotated",
        tagged: "2099-01-01T00:00:00Z",
      },
      ...tags.slice(0, 200),
    ],
  }, store);
  assertEquals(item.newTags.map((t) => t.tag), ["late"]);
});

Deno.test("AC3: a renamed repository, or one in other letter case, keeps its history", async () => {
  const store = new Store();
  await check({ releases: [R1] }, store, "acme/widgets");
  const { text } = await check(
    { releases: [R1], repo: "acme/gadgets" },
    store,
    "ACME/Widgets",
  );
  assertStringIncludes(text, "acme/gadgets: the latest release");
  assertStringIncludes(text, "Nothing new since the last check");
});

Deno.test("AC3: two repositories never share a history", async () => {
  const store = new Store();
  await check({ id: 1, repo: "a-b/c", releases: [R1] }, store, "a-b/c");
  const { item } = await check({ id: 2, repo: "a/b-c" }, store, "a/b-c");
  assertEquals(item.previousCheckAt, null);
  assertEquals(store.files.size, 2);
});

Deno.test("AC3: a stored check that can't be read is said, and replaced", async () => {
  for (const bad of ["not json", '{"format":99}']) {
    const store = new Store();
    store.files.set("snapshot-42", new TextEncoder().encode(bad));
    const { text } = await check({ releases: [R1] }, store);
    assertStringIncludes(
      text,
      "The last check's record could not be read, so there is nothing to compare with.",
    );
    const next = await check({ releases: [R1] }, store);
    assertStringIncludes(next.text, "Nothing new since the last check");
  }
});

Deno.test("AC3: a run whose answer could not be written does not use up what is new", async () => {
  const store = new Store();
  await check({}, store);
  store.failResult = true;
  await assertRejects(
    () => check({ releases: [R1] }, store),
    Error,
    "disk full",
  );
  store.failResult = false;
  const { item } = await check({ releases: [R1] }, store);
  assertEquals(item.newReleases.length, 1);
});

// ---- AC4: missing, unreadable, and gh's own failures ---------------------

const graphqlError = (type: string, message: string) => ({
  stdout: JSON.stringify({
    data: { repository: null },
    errors: [{ type, path: ["repository"], message }],
  }),
  stderr: `gh: ${message}`,
});

Deno.test("AC4: a repository that does not exist is reported, and nothing is kept", async () => {
  const store = new Store();
  const { item, text, handles } = await check({
    fail: graphqlError("NOT_FOUND", "Could not resolve to a Repository"),
  }, store);
  assertEquals(
    text,
    "acme/widgets does not exist on GitHub, or gh's sign-in can't see it.",
  );
  assertEquals(item.status, "not-found");
  assertEquals(store.files.size, 0);
  assertEquals(handles, 1);
});

Deno.test("AC4: a repository gh may not read is reported with GitHub's reason", async () => {
  const store = new Store();
  const { item, text } = await check({
    fail: graphqlError("FORBIDDEN", "Resource protected by SAML enforcement."),
  }, store);
  assertEquals(
    text,
    "acme/widgets can't be read with gh's sign-in. GitHub says: Resource protected by SAML enforcement.",
  );
  assertEquals(item.status, "unreadable");
  assertEquals(store.files.size, 0);
});

Deno.test("AC4: when gh itself fails, the run fails with what gh said and keeps nothing", async () => {
  const cases: Array<[Partial<GhResult>, string]> = [
    [
      { code: null, stderr: "gh could not start: not found" },
      "could not start",
    ],
    [{ code: 4, stderr: "please run:  gh auth login" }, "gh auth login"],
    [{ stderr: "error connecting to api.github.com" }, "error connecting"],
    [graphqlError("RATE_LIMITED", "API rate limit exceeded"), "rate limit"],
    [{ code: 0, stdout: "<html>" }, "not JSON"],
  ];
  for (const [fail, said] of cases) {
    const store = new Store();
    await assertRejects(() => check({ fail }, store), Error, said);
    assertEquals(store.files.size, 0);
    assertEquals(store.results.length, 0);
  }
});

Deno.test("AC4: a failing commit count other than 404 fails the run", async () => {
  await assertRejects(
    () =>
      check({
        releases: [R1],
        compare: { stderr: "gh: Bad Gateway (HTTP 502)" },
      }),
    Error,
    "502",
  );
});

Deno.test("AC4: a repo that is not owner/name is refused before gh is called", async () => {
  const { gh, calls } = fakeGh({});
  for (
    const repo of [
      "widgets",
      "a/b/c",
      "a/..",
      "a/.",
      "-a/b",
      "a b/c",
      "a/b?x=1",
      "a/b\n",
      "https://github.com/a/b",
    ]
  ) {
    await assertRejects(() => runWith({ repo }, gh), Error, "owner/name", repo);
  }
  assertEquals(calls, []);
});

Deno.test("the whole run stops at 7 seconds, and keeps nothing", async () => {
  const store = new Store();
  await assertRejects(
    () => check({ releases: [R1], slow: 7_500 }, store),
    Error,
    "GitHub did not answer within 7 seconds",
  );
  // Each call is quick enough alone, but not both together.
  await assertRejects(
    () => check({ releases: [R1], slow: 3_900 }, store),
    Error,
    "within 7 seconds",
  );
  assertEquals(store.files.size, 0);
  assertEquals(store.results.length, 0);
});

Deno.test("no new page is asked for after 3 seconds, and the answer says the list is partial", async () => {
  const { item, text } = await check({ releases: many(250), slow: 2_100 });
  assertEquals(item.partial.releases, true);
  assertStringIncludes(text, "Only the newest 200 of 250 releases were read.");
});

Deno.test("AC4: what gh or GitHub said is one safe line in the error too", async () => {
  const nasty = "bad\u001b[31m\ngateway " + "<p>".repeat(500);
  for (
    const fake of [
      { fail: { stderr: nasty } },
      { fail: graphqlError("OTHER", nasty) },
      { releases: [R1], compare: { stderr: nasty } },
    ] as Fake[]
  ) {
    const error = await assertRejects(
      () => check(fake),
      Error,
      "bad[31m gateway",
    );
    assert(error.message.length < 400, error.message);
  }
});

Deno.test("AC4: a commit count that isn't JSON is a clear, safe error", async () => {
  await assertRejects(
    () =>
      check({
        releases: [R1],
        compare: { code: 0, stdout: "<html>\u001b[31m\noops" },
      }),
    Error,
    "could not count the commits of acme/widgets: <html>[31m oops",
  );
});

Deno.test("a check logs what it reads and what it kept", async () => {
  const store = new Store();
  await check({ releases: [R1] }, store);
  assertEquals(store.logs, [
    'Checking {repo} {"repo":"acme/widgets"}',
    'Kept the check of {repo} {"repo":"acme/widgets"}',
  ]);
});

// ---- AC5: nothing is changed on GitHub -----------------------------------

Deno.test("AC5: every gh call is a GraphQL query or a plain GET", async () => {
  const seen: string[][] = [];
  for (
    const fake of [
      { releases: many(250), tags: [T1] },
      { tags: [T1] },
      {},
      { branch: null },
    ] as Fake[]
  ) seen.push(...(await check(fake)).calls);
  assert(seen.length > 8);
  for (const args of seen) {
    assertEquals(args[0], "api");
    if (args[1] === "graphql") {
      const rest = args.slice(2);
      for (let i = 0; i < rest.length; i += 2) {
        assertEquals(rest[i], "-f");
        assertMatch(rest[i + 1], /^(query|owner|name|after)=/);
      }
      const query = rest.find((a) => a.startsWith("query="))!;
      assertMatch(query, /^query=query\(/);
      assertNotMatch(query, /mutation/i);
    } else {
      assertEquals(args.length, 2, "a GET has no flag and no field");
      assertMatch(args[1], /^repos\/[^/]+\/[^/]+\/compare\//);
    }
  }
});

// ---- Text from GitHub ----------------------------------------------------

Deno.test("text from GitHub is one safe line", async () => {
  const { item, text } = await check({
    releases: [{
      ...R1,
      name: "a\nb\u001b[31m\u202ec\u200b ${{ vault.get(x, y) }} " +
        "z".repeat(300),
    }],
  });
  const first = text.split("\n")[0];
  assertStringIncludes(first, '("a b[31mc $ {{ vault.get(x, y) }} zzz');
  assertStringIncludes(first, '…"), published 2026-10-30.');
  assertEquals(item.latest!.name!.length, 101);
  assertNotMatch(JSON.stringify(item), /\$\{\{/);
});
