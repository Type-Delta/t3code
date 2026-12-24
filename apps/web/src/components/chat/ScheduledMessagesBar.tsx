import { useEffect, useRef } from "react";
import { part, plural, T, useGT } from "gt-react";
import { AlertCircleIcon, ArrowUpIcon, ClockIcon, XIcon } from "lucide-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledMessage } from "@t3tools/contracts/scheduledMessage";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { trimMessageText } from "@t3tools/shared/model";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

// Due rows are sent on the server's next tick; give it a moment before re-reading.
const DEADLINE_REFRESH_SLACK_MS = 6_000;
// While a due row is still pending, the server has not sent it yet; keep re-reading.
const DUE_POLL_MS = 3_000;
// Longer delays overflow setTimeout's 32-bit timer and fire immediately.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** A thread's messages waiting for their send time, shown above the composer. */
export function ScheduledMessagesBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly canOperateThread: boolean;
  readonly timestampFormat: TimestampFormat;
  /** Changes when the thread gains a message or run, such as a scheduled send landing. */
  readonly threadActivityKey: string;
}) {
  const query = useEnvironmentQuery(
    serverEnvironment.scheduledMessages({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  const messages = query.data?.messages ?? [];
  const nextPendingAt = messages
    .filter((message) => message.status === "pending")
    .reduce((soonest, message) => Math.min(soonest, Date.parse(message.sendAt)), Infinity);
  const { refresh } = query;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server sends due messages on its own clock, so re-read the list after the soonest deadline and until it is sent
  useEffect(() => {
    if (!Number.isFinite(nextPendingAt)) return;
    let interval: number | undefined;
    const pollWhileDue = () => {
      refresh();
      interval = window.setInterval(refresh, DUE_POLL_MS);
    };
    const untilDue = nextPendingAt - Date.now();
    const timer = window.setTimeout(
      pollWhileDue,
      untilDue > 0 ? Math.min(untilDue + DEADLINE_REFRESH_SLACK_MS, MAX_TIMER_DELAY_MS) : 0,
    );
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(interval);
    };
  }, [nextPendingAt, refresh]);
  const seenActivityKey = useRef(props.threadActivityKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a send by the server or another client changes the thread, not this list
  useEffect(() => {
    if (seenActivityKey.current === props.threadActivityKey) return;
    seenActivityKey.current = props.threadActivityKey;
    refresh();
  }, [props.threadActivityKey, refresh]);
  if (messages.length === 0) return null;
  return (
    <ol
      className="mx-auto mb-2 flex w-full max-w-(--chat-content-max-width) flex-col gap-1"
      data-scheduled-messages="true"
    >
      {messages.map((message) => (
        <ScheduledMessageRow
          key={message.id}
          environmentId={props.environmentId}
          threadId={props.threadId}
          canOperateThread={props.canOperateThread}
          timestampFormat={props.timestampFormat}
          message={message}
        />
      ))}
    </ol>
  );
}

function ScheduledMessageRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly canOperateThread: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly message: ScheduledMessage;
}) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const sendNow = useAtomCommand(serverEnvironment.sendScheduledMessageNow);
  const cancel = useAtomCommand(serverEnvironment.cancelScheduledMessage);
  const { message } = props;
  const failed = message.status === "failed";
  const target = {
    environmentId: props.environmentId,
    input: { threadId: props.threadId, scheduledMessageId: message.id },
  };
  const text = isAttachmentOnlyBootstrapPrompt(message.text)
    ? ""
    : trimMessageText(composerFileLinksToPlainText(message.text)).replace(/\s+/g, " ");
  const preview =
    text ||
    gt`${plural(
      { count: message.attachmentCount },
      {
        one: part`${{ count: message.attachmentCount }} attachment`,
        other: part`${{ count: message.attachmentCount }} attachments`,
      },
    )}`;
  const when = formatUpcomingTimestamp(
    message.sendAt,
    props.timestampFormat,
    Date.parse(`${nowMinute}:00Z`),
  );
  return (
    <li className="flex min-w-0 items-center gap-2 rounded-xl border border-dashed border-muted-foreground/40 py-1 ps-3 pe-1 text-muted-foreground text-xs">
      {failed ? (
        <AlertCircleIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />
      ) : (
        <ClockIcon aria-hidden className="size-3.5 shrink-0" />
      )}
      <span className="shrink-0 text-foreground tabular-nums">{when}</span>
      <Badge variant="outline" size="sm">
        {message.deliveryMode === "steer" ? <T>Steer</T> : <T>Queue</T>}
      </Badge>
      <span className="min-w-0 flex-1 truncate">
        {failed ? (message.errorMessage ?? gt`Could not send.`) : preview}
      </span>
      {failed ? null : (
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={!props.canOperateThread}
          onClick={() => void sendNow(target)}
        >
          <ArrowUpIcon />
          <T>Send now</T>
        </Button>
      )}
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={failed ? gt`Dismiss scheduled message` : gt`Cancel scheduled message`}
            disabled={!props.canOperateThread}
            onClick={() => void cancel(target)}
          />
        }
        label={failed ? gt`Dismiss` : gt`Cancel scheduled message`}
      >
        <XIcon />
      </SharedTooltipTrigger>
    </li>
  );
}
