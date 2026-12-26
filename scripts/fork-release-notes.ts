#!/usr/bin/env node
/**
 * Builds the body of a fork release: the unofficial-fork alert, the changes, then a folded list of
 * every commit in the range that upstream does not have. The changes come from
 * `.github/release-notes.md` when it changed since the previous release, else from commit subjects.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const NOTES_FILE = ".github/release-notes.md";

// The app drops GitHub alerts from its update popup, so keep every standing notice inside this one.
const NOTICE = `> [!IMPORTANT]
> **Unofficial fork notice**
>
> This is an unofficial personal fork derived from the [T3 Code source code](https://github.com/pingdotgg/t3code). It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. For the official T3 Code application and releases, visit [pingdotgg/t3code](https://github.com/pingdotgg/t3code).
>
> Windows and Linux builds are unsigned. macOS builds are self-signed and not notarized. On first install, use System Settings → Privacy & Security → Open Anyway. Later updates install in-app.
>
> CLI archives for macOS arm64, Linux x64 and Windows x64 are attached with \`SHA256SUMS\` for the install scripts and shared T3 Code updates. No \`t3\` npm package is published, and \`t3 update\` and remote server self-update still follow upstream releases.`;

class ForkReleaseNotesError extends Schema.TaggedError<ForkReleaseNotesError>()(
  "ForkReleaseNotesError",
  { message: Schema.String },
) {}

interface ForkCommit {
  readonly sha: string;
  readonly author: string;
  readonly subject: string;
}

interface Release {
  readonly tagName: string;
  readonly isDraft: boolean;
}

/** Stable follows the last stable; a nightly follows the newest release of either channel. */
export function previousReleaseTag(
  releases: ReadonlyArray<Release>,
  mergedTags: ReadonlySet<string>,
  tag: string,
): string | undefined {
  const nightly = tag.includes("-");
  return releases
    .filter(({ isDraft, tagName }) => !isDraft && mergedTags.has(tagName) && tagName !== tag)
    .map(({ tagName }) => tagName)
    .filter((candidate) => nightly || !candidate.includes("-"))
    .toSorted((left, right) => compareSemverVersions(right.slice(1), left.slice(1)))[0];
}

/** Keeps commit text from opening an HTML tag or notifying someone from the release page. */
const plain = (text: string) => text.replaceAll("<", "&lt;").replaceAll("@", "@\u200b");
const plural = (count: number, word: string) =>
  `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`;
const accountKey = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

function commitSections(commits: ReadonlyArray<ForkCommit>, credit: (author: string) => string) {
  const sections = [
    { title: "New", types: ["feat"] },
    { title: "Fixes and improvements", types: ["fix", "perf"] },
  ];
  return sections.flatMap(({ title, types }) => {
    const items = commits.flatMap(({ author, subject }) => {
      const match = /^(\w+)(?:\([^)]*\))?!?:\s*(.+)$/.exec(subject);
      if (!match?.[1] || !match[2] || !types.includes(match[1])) return [];
      // Leaves identifiers such as task_cancel alone.
      const text = match[2].replace(/^[a-z]+\b/, (word) => word[0]!.toUpperCase() + word.slice(1));
      return [`- ${plain(text)}${credit(author)}`];
    });
    return items.length > 0 ? [`### ${title}\n\n${items.join("\n")}`] : [];
  });
}

export function buildForkReleaseNotes(input: {
  readonly repository: string;
  readonly tag: string;
  readonly previousTag: string;
  readonly commits: ReadonlyArray<ForkCommit>;
  readonly upstreamCount: number;
  /** Contents of the notes file, or undefined when it did not change in this range. */
  readonly written: string | undefined;
}): string {
  const owner = accountKey(input.repository.split("/")[0] ?? "");
  const credit = (author: string) =>
    accountKey(author) === owner ? "" : ` (thanks ${plain(author)})`;
  const written = input.written?.replace(/<!--[\s\S]*?-->/g, "").trim();
  const upstream =
    input.upstreamCount > 0
      ? `Includes ${plural(input.upstreamCount, "commit")} from upstream T3 Code.`
      : "";
  const changes =
    written ||
    commitSections(input.commits, credit).join("\n\n") ||
    upstream ||
    "Maintenance release with no user-facing changes.";
  const compare = `https://github.com/${input.repository}/compare/${input.previousTag}...${input.tag}`;
  const log = input.commits
    .map(({ author, sha, subject }) => `- ${plain(subject)} (${sha})${credit(author)}`)
    .join("\n");
  // The app cuts the notes at this exact summary text.
  const folded = [
    "<details>\n<summary>Full changelog</summary>",
    log,
    upstream,
    `[Compare with ${input.previousTag}](${compare})`,
    "</details>",
  ];
  return `${[NOTICE, changes, ...folded].filter(Boolean).join("\n\n")}\n`;
}

const run = Effect.fn("forkReleaseNotes.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(command, args, { stderr: "inherit" }));
  const [stdout, exitCode] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (Number(exitCode) !== 0) {
    return yield* new ForkReleaseNotesError({
      message: `${command} ${args.join(" ")} exited with ${exitCode}.`,
    });
  }
  return stdout.split("\n").filter((line) => line !== "");
}, Effect.scoped);

const decodeReleases = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ tagName: Schema.String, isDraft: Schema.Boolean })),
  ),
);

const command = Command.make(
  "fork-release-notes",
  {
    repository: Flag.String("repository").pipe(Flag.withDescription("GitHub owner/name.")),
    tag: Flag.String("tag").pipe(Flag.withDescription("Tag being released.")),
    ref: Flag.String("ref").pipe(Flag.withDescription("Commit being released.")),
    upstream: Flag.String("upstream").pipe(Flag.withDescription("Fetched upstream branch.")),
    output: Flag.String("output").pipe(Flag.withDescription("File to write the notes to.")),
  },
  ({ repository, tag, ref, upstream, output }) =>
    Effect.gen(function* () {
      const [releaseList, mergedTags] = yield* Effect.all([
        run(
          "gh",
          `release list --repo ${repository} --limit 200 --json tagName,isDraft`.split(" "),
        ),
        run("git", ["tag", "--merged", ref]),
      ]);
      const releases = yield* decodeReleases(releaseList.join("\n"));
      const previousTag = previousReleaseTag(releases, new Set(mergedTags), tag);
      if (previousTag === undefined) {
        return yield* new ForkReleaseNotesError({ message: `No release precedes ${tag}.` });
      }
      const range = `${previousTag}..${ref}`;
      const [log, all, changedNotes] = yield* Effect.all([
        run("git", ["log", "--no-merges", "--format=%h%x1f%an%x1f%s", range, `^${upstream}`]),
        run("git", ["rev-list", "--no-merges", "--count", range]),
        run("git", ["diff", "--name-only", previousTag, ref, "--", NOTES_FILE]),
      ]);
      const commits = log.map((line): ForkCommit => {
        const [sha = "", author = "", subject = ""] = line.split("\x1f");
        return { sha, author, subject };
      });
      const written =
        changedNotes.length > 0
          ? (yield* run("git", ["show", `${ref}:${NOTES_FILE}`])).join("\n")
          : undefined;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        output,
        buildForkReleaseNotes({
          repository,
          tag,
          previousTag,
          commits,
          upstreamCount: Number(all[0]) - commits.length,
          written,
        }),
      );
      yield* Effect.logInfo(
        `${range}: ${commits.length} fork commits, notes from ${written === undefined ? "commits" : NOTES_FILE}`,
      );
    }),
).pipe(Command.withDescription("Write the body of a fork release."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
