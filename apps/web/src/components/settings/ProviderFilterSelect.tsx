import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { T, useGT } from "gt-react";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const ALL_PROVIDERS = "__all__";

/** Picks one of an environment's enabled provider instances; null means all of them. */
export function ProviderFilterSelect(props: {
  environmentId: EnvironmentId;
  value: ProviderInstanceId | null;
  onChange: (next: ProviderInstanceId | null) => void;
  /** The instances to offer, when a project enables a different set from the environment. */
  instanceIds?: ReadonlyArray<ProviderInstanceId>;
}) {
  const gt = useGT();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const entries = deriveProviderInstanceEntries(providers ?? []).filter((entry) =>
    props.instanceIds === undefined ? entry.enabled : props.instanceIds.includes(entry.instanceId),
  );
  const selected = entries.find((entry) => entry.instanceId === props.value);
  return (
    <Select
      value={selected?.instanceId ?? ALL_PROVIDERS}
      onValueChange={(next) => {
        const entry = entries.find((candidate) => candidate.instanceId === next);
        props.onChange(entry?.instanceId ?? null);
      }}
    >
      <SelectTrigger size="sm" aria-label={gt`Filter by provider`}>
        <SelectValue>
          {selected ? (
            <span className="flex min-w-0 items-center gap-2">
              <ProviderInstanceIcon
                driverKind={selected.driverKind}
                displayName={selected.displayName}
                accentColor={selected.accentColor}
                acpRegistryIconUrl={selected.acpRegistryIconUrl}
                badgeContent="none"
                size="compact"
              />
              <span className="truncate">{selected.displayName}</span>
            </span>
          ) : (
            gt`All providers`
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        <SelectItem value={ALL_PROVIDERS}>
          <T>All providers</T>
        </SelectItem>
        {entries.map((entry) => (
          <SelectItem key={entry.instanceId} value={entry.instanceId}>
            <span className="flex min-w-0 items-center gap-2">
              <ProviderInstanceIcon
                driverKind={entry.driverKind}
                displayName={entry.displayName}
                accentColor={entry.accentColor}
                acpRegistryIconUrl={entry.acpRegistryIconUrl}
                badgeContent="none"
                size="compact"
              />
              <span className="truncate">{entry.displayName}</span>
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
