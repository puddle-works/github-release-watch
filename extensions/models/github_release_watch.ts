/**
 * @puddleworks/github-release-watch — Upstream release and activity check
 *
 * For one GitHub repository, report its latest release (or its latest tag when
 * it has no releases), how many commits are on the default branch since, and
 * which releases and tags are new since the previous check of the same
 * repository. "Latest" is the release published last, prereleases included and
 * marked, with the latest full release named beside one. It reads GitHub with
 * gh and changes nothing there; each check is kept in swamp data.
 *
 * Out of scope:
 * - Downloading or installing release assets (see #140)
 * - Watching on a schedule or sending notifications
 * - Issues, pull requests and stars
 *
 * First drafted by puddleworks-factory from the app spec `github-release-watch`.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { type Gh, realGh } from "./_lib/cli.ts";
import {
  newSince,
  type Snapshot,
  snapshotOf,
  SnapshotSchema,
} from "./_lib/compare.ts";
import {
  type Found,
  type NotRead,
  readRepository,
  type Release,
  type Tag,
} from "./_lib/read.ts";
import { clean } from "./_lib/text.ts";

/** Settings fixed once per model instance by the builder, not the person running it. */
export const GlobalArgsSchema = z.object({});
/** The settings, as the run method receives them. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments for `run` — one per specification input. */
export const RunArgsSchema = z.object({
  repo: z.string().min(1).describe(
    "The GitHub repository to check, as owner/name, such as octocat/hello-world.",
  ),
});
/** The inputs of one run. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

/** A release or tag, as the answer names it. */
export const EntrySchema = z.object({
  kind: z.enum(["release", "tag"]),
  tag: z.string(),
  name: z.string().nullable().describe("The release's name; null for a tag."),
  date: z.string().nullable().describe(
    "When the release was published, or the date of the tag's commit.",
  ),
  prerelease: z.boolean(),
});
/** A release or tag. */
export type Entry = z.infer<typeof EntrySchema>;

/** The report on one repository: the one item of a result. */
export const ReportSchema = z.object({
  repo: z.string().describe("The repository's current owner/name."),
  status: z.enum(["found", "not-found", "unreadable"]),
  latest: EntrySchema.nullable().describe(
    "The newest published release, or the newest tag when there are no releases.",
  ),
  latestFull: EntrySchema.nullable().describe(
    "The newest published release that is not a prerelease.",
  ),
  defaultBranch: z.string().nullable(),
  latestCommitAt: z.string().nullable(),
  commitsSince: z.number().int().nullable().describe(
    "Commits on the default branch since the latest release or tag; null when they can't be counted.",
  ),
  previousCheckAt: z.string().nullable().describe(
    "When the check this one is compared with was; null when there is none.",
  ),
  newReleases: z.array(EntrySchema),
  newTags: z.array(EntrySchema).describe(
    "New tags, without those of a release in newReleases.",
  ),
  partial: z.object({ releases: z.boolean(), tags: z.boolean() }).describe(
    "True for a list too long to read to its end.",
  ),
  text: z.string().describe("The answer as text."),
});
/** The report on one repository. */
export type Report = z.infer<typeof ReportSchema>;

/** One run's result: the report on the repository, as its one item. */
export const ResultSchema = z.object({
  args: RunArgsSchema,
  items: z.array(ReportSchema).describe("The report, as one item."),
  ranAt: z.iso.datetime(),
});
/** One run's result, as written to the result resource. */
export type Result = z.infer<typeof ResultSchema>;

/** The most new releases and tags the answer lists; the result has them all. */
export const MAX_LISTED = 20;

const day = (date: string) => new Date(date).toISOString().slice(0, 10);
const minute = (date: string) =>
  `${new Date(date).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const releaseEntry = (r: Release): Entry => ({
  kind: "release",
  tag: clean(r.tag),
  name: r.name === null ? null : clean(r.name) || null,
  date: r.publishedAt,
  prerelease: r.prerelease,
});
const tagEntry = (t: Tag): Entry => ({
  kind: "tag",
  tag: clean(t.name),
  name: null,
  date: t.date,
  prerelease: false,
});

/** `v1.0.0 ("The name"), published 2026-10-30 (a prerelease)`, or a tag's. */
function described(e: Entry): string {
  if (e.kind === "tag") {
    return e.date
      ? `${e.tag}, on a commit from ${day(e.date)}`
      : `${e.tag}, which is not on a commit`;
  }
  const name = e.name && e.name !== e.tag ? ` ("${e.name}")` : "";
  return `${e.tag}${name}, published ${day(e.date!)}${
    e.prerelease ? " (a prerelease)" : ""
  }`;
}

/** The lines on the latest release or tag and the commits since. */
function latestLines(r: Omit<Report, "text">): string[] {
  const { latest, latestFull, repo, commitsSince: n } = r;
  const branch = r.defaultBranch;
  const date = r.latestCommitAt && day(r.latestCommitAt);
  if (!latest) {
    return [
      `No releases or tags yet. ${
        date
          ? `The latest commit on ${branch} of ${repo} is from ${date}.`
          : `${repo} has no commits.`
      }`,
    ];
  }
  const lines = [
    latest.kind === "release"
      ? `${repo}: the latest release is ${described(latest)}.`
      : `${repo}: no releases; the latest tag is ${described(latest)}.`,
  ];
  if (latest.prerelease) {
    lines.push(
      latestFull
        ? `The latest full release is ${described(latestFull)}.`
        : "There is no full release yet.",
    );
  }
  if (date) {
    const count = n === null
      ? `Commits on ${branch} since can't be counted`
      : `${n === 0 ? "No" : n} commit${n === 1 ? "" : "s"} on ${branch} since`;
    lines.push(`${count}; the latest is from ${date}.`);
  }
  return lines;
}

/** The lines on what is new since the previous check. */
function newLines(r: Omit<Report, "text">, unreadable: boolean): string[] {
  if (unreadable) {
    return [
      "The last check's record could not be read, so there is nothing to compare with.",
    ];
  }
  if (r.previousCheckAt === null) {
    return [
      "This is the first check of this repository, so there is nothing to compare with yet.",
    ];
  }
  const since = `since the last check (${minute(r.previousCheckAt)})`;
  const all = [...r.newReleases, ...r.newTags];
  if (all.length === 0) return [`Nothing new ${since}.`];
  const more = all.length - MAX_LISTED;
  return [
    `New ${since}:`,
    ...all.slice(0, MAX_LISTED).map((e) => `- ${e.kind} ${described(e)}`),
    ...(more > 0 ? [`… and ${more} more`] : []),
  ];
}

/** The report on a repository that was read, compared with the check before. */
function report(
  found: Found,
  before: Snapshot | "unreadable" | null,
): Report {
  const previous = before === "unreadable" ? null : before;
  const fresh = previous
    ? newSince(previous, found)
    : { releases: [], tags: [] };
  const { latest, unread } = found;
  const r = {
    repo: found.repo,
    status: found.status,
    latest: latest === null
      ? null
      : "release" in latest
      ? releaseEntry(latest.release)
      : tagEntry(latest.tag),
    latestFull: found.latestFull && releaseEntry(found.latestFull),
    defaultBranch: found.head && clean(found.head.branch),
    latestCommitAt: found.head?.date ?? null,
    commitsSince: found.commitsSince,
    previousCheckAt: previous?.checkedAt ?? null,
    newReleases: fresh.releases.map(releaseEntry),
    newTags: fresh.tags.map(tagEntry),
    partial: { releases: unread.releases !== null, tags: unread.tags !== null },
  };
  const cut = (["releases", "tags"] as const).flatMap((list) => {
    const u = unread[list];
    return u
      ? [`Only the newest ${u.read} of ${u.total} ${list} were read.`]
      : [];
  });
  const text = [
    ...latestLines(r),
    ...cut,
    ...newLines(r, before === "unreadable"),
  ].join("\n");
  return { ...r, text };
}

/** The report on a repository that does not exist or can't be read. */
function unavailable({ repo, status, reason }: NotRead): Report {
  return {
    repo,
    status,
    latest: null,
    latestFull: null,
    defaultBranch: null,
    latestCommitAt: null,
    commitsSince: null,
    previousCheckAt: null,
    newReleases: [],
    newTags: [],
    partial: { releases: false, tags: false },
    text: status === "not-found"
      ? `${repo} does not exist on GitHub, or gh's sign-in can't see it.`
      : `${repo} can't be read with gh's sign-in. GitHub says: ${reason}`,
  };
}

/** Reads one repository with the given gh and clock. It changes nothing. */
export function runWith(
  args: RunArgs,
  gh: Gh,
  now: () => number = Date.now,
): Promise<Found | NotRead> {
  return readRepository(args.repo, gh, now);
}

/**
 * Reads one repository from GitHub: its releases, tags, latest commit and the
 * commits since the latest release or tag. Changes nothing there. The method
 * compares it with the check before, and keeps it.
 */
export async function run(
  args: RunArgs,
  _settings: GlobalArgs,
): Promise<Array<Found | NotRead>> {
  return [await runWith(args, realGh)];
}

/** What the run method calls. Tests swap `run` here to check the wiring without the real behaviour. */
export const behaviour = { run };

interface MethodContext {
  globalArgs: GlobalArgs;
  logger?: {
    info: (message: string, values: Record<string, unknown>) => void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  // swamp always gives these; the generated test, which stubs `run`, does not.
  modelType?: unknown;
  modelId?: string;
  createFileWriter?: (
    specName: string,
    name: string,
  ) => { writeText: (text: string) => Promise<{ name: string }> };
  dataRepository?: {
    getContent: (
      type: unknown,
      modelId: string,
      name: string,
    ) => Promise<Uint8Array | null>;
  };
}

/** Reads and writes the kept check of one repository, by GitHub's number for it. */
function kept(context: MethodContext, id: number) {
  const { createFileWriter, dataRepository, modelType, modelId } = context;
  if (!createFileWriter || !dataRepository || modelId === undefined) {
    throw new Error("swamp gave this run no way to read or keep checks");
  }
  const name = `snapshot-${id}`;
  return {
    // Read as bytes: readResource would resolve a tag that looks like a vault
    // reference.
    read: async (): Promise<Snapshot | "unreadable" | null> => {
      const bytes = await dataRepository.getContent(modelType, modelId, name);
      if (bytes === null) return null;
      try {
        return SnapshotSchema.parse(
          JSON.parse(new TextDecoder().decode(bytes)),
        );
      } catch {
        return "unreadable";
      }
    },
    write: (snapshot: Snapshot) =>
      createFileWriter("snapshot", name).writeText(JSON.stringify(snapshot)),
  };
}

const PURPOSE =
  "For one GitHub repository, report its latest release (or its latest tag when it has no releases), how many commits are on the default branch since, and which releases and tags are new since the previous check of the same repository.";

/** The `@puddleworks/github-release-watch` model: one `run` method that writes one result and keeps the check. */
export const model = {
  type: "@puddleworks/github-release-watch",
  version: "2026.12.22.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description:
        "The report on one repository, as one item: its latest release or tag, the commits on the default branch since, and the releases and tags new since the previous check. `text` is the whole answer.",
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  files: {
    snapshot: {
      description:
        "What one check of one repository saw, as JSON: every release and tag read, and when. Named by GitHub's number for the repository; the next check of it compares with the latest version.",
      contentType: "application/json",
      lifetime: "infinite" as const,
      garbageCollection: 100,
    },
  },
  methods: {
    run: {
      description: PURPOSE,
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        context.logger?.info("Checking {repo}", { repo: clean(args.repo) });
        // Taken before reading, so what appears meanwhile is dated after it.
        const checkedAt = new Date().toISOString();
        const seen = await behaviour.run(args, context.globalArgs);
        const ranAt = new Date().toISOString();
        const items: Report[] = [];
        const keep: Array<() => Promise<{ name: string }>> = [];
        for (const one of seen) {
          if (one.status !== "found") {
            items.push(unavailable(one));
            continue;
          }
          const store = kept(context, one.id);
          items.push(report(one, await store.read()));
          keep.push(async () => {
            const handle = await store.write(snapshotOf(one, checkedAt));
            context.logger?.info("Kept the check of {repo}", {
              repo: one.repo,
            });
            return handle;
          });
        }
        const result: Result = { args, items, ranAt };
        // The answer first: if it can't be written, what is new stays new.
        const dataHandles = [
          await context.writeResource("result", "result", result),
        ];
        for (const write of keep) dataHandles.push(await write());
        return { dataHandles };
      },
    },
  },
};
