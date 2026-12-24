import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useRightPanelStore } from "./rightPanelStore";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { findSplitViewGroupForThread, useSplitViewStore } from "./splitViewStore";
import { environmentThreadShells } from "./state/threads";
import { isThreadPoppedOut } from "./threadPopoutStore";

export function prepareSplitPanelReveal(threadRef: ScopedThreadRef): void {
  const group = findSplitViewGroupForThread(useSplitViewStore.getState(), threadRef);
  if (!group || isThreadPoppedOut(threadRef)) return;
  const hidden = appAtomRegistry.get(environmentThreadShells.hiddenThreadKeysAtom);
  if (hidden.has(threadKey(threadRef))) return;
  if (group.paneRefs.filter((ref) => !hidden.has(threadKey(ref))).length < 2) return;
  useRightPanelStore.getState().prepareSplitPanelReveal(threadRef);
}

/** Apply the saved layout before routing to a thread. Return whether this pane switch replaces history. */
export function prepareSplitViewThreadNavigation(threadRef: ScopedThreadRef): boolean {
  const state = useSplitViewStore.getState();
  const group = findSplitViewGroupForThread(state, threadRef);
  const switchingWithinActiveGroup = group?.id === state.activeGroupId;
  if (group) {
    state.resumeSplit(threadRef);
  } else {
    state.exitSplit();
  }
  return switchingWithinActiveGroup;
}
