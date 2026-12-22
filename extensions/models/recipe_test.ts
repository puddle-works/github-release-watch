/**
 * Tests of the recipe's pattern and tag: what it answers, what it leaves
 * alone, and the repository it passes on.
 *
 * @module
 */
import { assertEquals, assertMatch } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";

const file = new URL(
  "../../workflows/workflow-github-release-watch-recipe.yaml",
  import.meta.url,
);
const tag = JSON.parse(
  (parse(await Deno.readTextFile(file)) as {
    tags: { puddlerouterRecipe: string };
  }).tags.puddlerouterRecipe,
);
// As the recipe engine compiles it: the whole turn, in any letter case.
const pattern = new RegExp(`^(?:${tag.pattern})$`, "i");
const repoIn = (text: string) => pattern.exec(text)?.[1] ?? null;

Deno.test("the recipe answers both agreed phrases", () => {
  assertEquals(
    repoIn("has swamp-club/slackwater released"),
    "swamp-club/slackwater",
  );
  assertEquals(
    repoIn("latest release of puddle-works/puddleworks-capture"),
    "puddle-works/puddleworks-capture",
  );
  assertEquals(
    repoIn("Has Swamp-Club/Slackwater Released?"),
    "Swamp-Club/Slackwater",
  );
});

Deno.test("closing punctuation is never part of the repository", () => {
  for (const end of ["", ".", "...", "?", "!", " ?", "?!"]) {
    assertEquals(
      repoIn(`latest release of owner/repo${end}`),
      "owner/repo",
      end,
    );
    assertEquals(repoIn(`has owner/repo released${end}`), "owner/repo", end);
  }
});

Deno.test("a repository name with dots, hyphens or one letter is kept whole", () => {
  for (
    const repo of [
      "owner/repo.js",
      "owner/my.repo",
      "owner/repo-1",
      "o/r",
      "owner/.github",
      "my-org/a_b",
    ]
  ) {
    assertEquals(repoIn(`latest release of ${repo}`), repo);
    assertEquals(repoIn(`latest release of ${repo}.`), repo);
    assertEquals(repoIn(`has ${repo} released`), repo);
  }
});

Deno.test("other sentences are left alone", () => {
  for (
    const text of [
      "has a/b",
      "has a/b.",
      "latest release of a/b released",
      "latest release of a/b released.",
      "latest release of a",
      "latest release of a/b/c",
      "has the team released",
      "has a/b released the docs",
      "what is the latest release of a/b and why",
      "a/b released",
      "has a/b been released",
    ]
  ) assertEquals(repoIn(text), null, text);
});

Deno.test("the recipe shows the answer's text, and the agreed empty answer", () => {
  assertEquals(tag.each, { path: "items", line: "{text}" });
  assertEquals(tag.template, "{lines}");
  assertEquals(tag.empty, "No releases or tags yet.");
  assertEquals(tag.inputs, { repo: { capture: 1, as: "repo" } });
  assertMatch(tag.source.url, /3f969962-8174-4aae-9125-fc9feceb0e4a$/);
  assertEquals(tag.source.version, 2);
});
