import { assert, it } from "@effect/vitest";

import { buildForkReleaseNotes, previousReleaseTag } from "./fork-release-notes.ts";

const release = (tagName: string, isDraft = false) => ({ tagName, isDraft });

it("compares a stable with the last stable and a nightly with the newest release", () => {
  const releases = [
    release("v0.1.1703-nightly.20261226.1"),
    release("v0.1.1702"),
    release("v0.1.1702-nightly.20261224.1"),
    release("v0.1.1701"),
    release("v0.1.1799", true),
    release("v0.1.1604"),
  ];
  const merged = new Set(releases.map(({ tagName }) => tagName));
  const previous = (tag: string, tags = merged) => previousReleaseTag(releases, tags, tag);

  assert.equal(previous("v0.1.1703"), "v0.1.1702");
  assert.equal(previous("v0.1.1703-nightly.20261228.1"), "v0.1.1703-nightly.20261226.1");
  assert.equal(previous("v0.1.1605", new Set(["v0.1.1604"])), "v0.1.1604");
});

const input = {
  repository: "Type-Delta/t3code",
  tag: "v0.1.1703",
  previousTag: "v0.1.1702",
  upstreamCount: 0,
  written: undefined,
  commits: [
    { sha: "aaa1111", author: "typedelta", subject: "feat(web): show <Thing> for @someone" },
    { sha: "bbb2222", author: "Ada", subject: "fix: keep drafts" },
    { sha: "ccc3333", author: "Type-Delta", subject: "docs(fork): record it" },
  ],
};
/** What sits between the notice and the folded list. */
const changes = (notes: string) =>
  notes.split(/\n\n(?=<details>)/)[0]?.split("follow upstream releases.\n\n")[1];

it("lists user-facing fork commits and credits other people", () => {
  assert.equal(
    changes(buildForkReleaseNotes(input)),
    "### New\n\n- Show &lt;Thing> for @\u200bsomeone\n\n### Fixes and improvements\n\n- Keep drafts (thanks Ada)",
  );
});

it("prefers written notes, and ignores a file that holds only its instructions", () => {
  const written = "<!--\nHow to write notes\n-->\n";
  assert.equal(
    changes(buildForkReleaseNotes({ ...input, written: `${written}\n- **Drafts.** Kept.\n` })),
    "- **Drafts.** Kept.",
  );
  assert.equal(
    changes(buildForkReleaseNotes({ ...input, written })),
    changes(buildForkReleaseNotes(input)),
  );
});
