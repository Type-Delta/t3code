import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/**
 * A thread's messages waiting to be sent at a chosen time. Every mutation refreshes that
 * thread's list; the server sends due ones on its own, so viewers also refresh at the deadline.
 */
export function createScheduledMessageEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const scheduledMessages = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:thread:scheduled-messages",
    tag: WS_METHODS.threadScheduledMessagesList,
  });
  const refreshThread = (
    target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly threadId: ThreadId };
    },
    registry: { readonly refresh: (atom: Atom.Atom<unknown>) => void },
  ) =>
    Effect.sync(() =>
      registry.refresh(
        scheduledMessages({
          environmentId: target.environmentId,
          input: { threadId: target.input.threadId },
        }),
      ),
    );
  return {
    scheduledMessages,
    scheduleMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread:schedule-message",
      tag: WS_METHODS.threadScheduledMessagesSchedule,
      onSettled: refreshThread,
    }),
    cancelScheduledMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread:cancel-scheduled-message",
      tag: WS_METHODS.threadScheduledMessagesCancel,
      onSettled: refreshThread,
    }),
    sendScheduledMessageNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread:send-scheduled-message-now",
      tag: WS_METHODS.threadScheduledMessagesSendNow,
      onSettled: refreshThread,
    }),
  };
}
