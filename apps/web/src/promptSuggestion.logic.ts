import type { PromptSuggestionPreference } from "@t3tools/contracts/providerPolicy";
import type { ClientSettings } from "@t3tools/contracts/settings";

/**
 * The suggestion preference a human-sent turn carries. Older servers decode the missing
 * `promptSuggestionsEnabled` setting as false, so their turns opt out of hidden suggestions.
 */
export function promptSuggestionPreference(
  settings: Pick<ClientSettings, "claudeNativePromptSuggestions">,
  serverSettings: { readonly promptSuggestionsEnabled: boolean } | undefined,
): PromptSuggestionPreference {
  return {
    enabled: serverSettings?.promptSuggestionsEnabled === true,
    claudeNative: settings.claudeNativePromptSuggestions,
  };
}
