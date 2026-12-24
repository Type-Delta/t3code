/** Names a build of this unofficial fork. Stage labels stay as upstream has them; only the name shown differs. */
export function formatAppDisplayName(input: {
  readonly baseName: string;
  readonly stageLabel: string;
}): string {
  const stage = input.stageLabel.trim().toLowerCase();
  const suffix =
    stage === "beta" || stage === "latest"
      ? "Unofficial"
      : stage === "nightly"
        ? "Unofficial Nightly"
        : input.stageLabel;
  return `${input.baseName} (${suffix})`;
}
