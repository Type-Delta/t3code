import { createFileRoute } from "@tanstack/react-router";
import { ManagementApiKeysSettings } from "../components/settings/ManagementApiKeysSettings";
import { ConnectionsSettings } from "../components/settings/ConnectionsSettings";

function SettingsAccessRoute() {
  return (
    <ConnectionsSettings view="access">
      <ManagementApiKeysSettings />
    </ConnectionsSettings>
  );
}

export const Route = createFileRoute("/_chat/settings/access")({
  component: SettingsAccessRoute,
});
