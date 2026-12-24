import { mSource, useMessages, T, msg, useGT } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { MessageResolver } from "~/i18n/messages";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2LimitRecovery,
  OrchestrationV2LimitRecoveryUpdate,
} from "@t3tools/contracts/orchestrationV2";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import {
  isIndefiniteSnooze,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import { deadlineStore } from "@t3tools/client-runtime/clock";
import {
  limitRecoveryOwnsSnooze,
  limitRecoveryResetAt,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import { GaugeIcon } from "lucide-react";
import { useState } from "react";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { OpenAI } from "../Icons";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { Button, InlineButton } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { copyAdminRequest } from "./ThreadErrorBanner";
import { requestCustomSnooze } from "../customSnoozeDialogStore";

type RecoveryProps = {
  runId: RunId;
  errorCode: string | null;
  /** The reset the notice offers: the provider's, or the retry time a recovery carries. */
  resetAt: string | null;
  providerResetAt: string | null;
  stoppedAt: string;
  settled: boolean;
  requestPending: boolean;
  snoozedUntil: string | null;
  recovery: OrchestrationV2LimitRecovery | null;
  timestampFormat: TimestampFormat;
  resetPassed?: boolean;
  displayPassed?: boolean;
  onChange: (recovery: OrchestrationV2LimitRecoveryUpdate) => Promise<void>;
  retryPresets?: ReadonlyArray<SnoozePreset>;
  /** `keepSnooze`: the recovery holds an active snooze that should move to the new time. */
  onScheduleRetry?: (snoozedUntil: string, keepSnooze: boolean) => Promise<void>;
};

function parseEpochMs(isoDate: string | null): number | null {
  if (isoDate === null) return null;
  const parsed = Date.parse(isoDate);
  return Number.isFinite(parsed) ? parsed : null;
}

function limitRecoveryScheduleState(
  props: Pick<
    RecoveryProps,
    | "runId"
    | "errorCode"
    | "resetAt"
    | "stoppedAt"
    | "settled"
    | "requestPending"
    | "recovery"
    | "snoozedUntil"
    | "resetPassed"
  >,
) {
  // Without a provider reset, a retry time the user armed stands in for it.
  const armedAt = limitRecoveryResetAt(props);
  const resetAt = limitRecoveryResetAt({
    ...props,
    nowMs: props.resetPassed && armedAt !== null ? Date.parse(armedAt) : undefined,
  });
  // The server refuses recovery changes while a request is pending.
  const canManualSchedule = !props.settled && !props.requestPending;
  const canSchedule =
    canManualSchedule && resetAt !== null && Date.parse(resetAt) > Date.parse(props.stoppedAt);
  const scheduled =
    props.recovery?.runId === props.runId &&
    props.recovery.resetAt === resetAt &&
    props.recovery.autoResume;
  const resumes = canSchedule && scheduled;
  const displayAt =
    resumes && resetAt && props.snoozedUntil && Date.parse(props.snoozedUntil) > Date.parse(resetAt)
      ? props.snoozedUntil
      : resetAt;
  // A rate limit always offers a manual retry, even without a usable provider reset.
  const canScheduleRetry = canManualSchedule;
  return { resetAt, canSchedule, canScheduleRetry, scheduled, resumes, displayAt };
}

export function useUsageLimitRecoveryBannerItem(
  props: RecoveryProps | null,
  providedResolve?: MessageResolver,
): ComposerBannerStackItem | null {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  const resetPassed = useDeadlinePassed(
    props === null ? null : parseEpochMs(limitRecoveryResetAt(props)),
  );
  const displayAt =
    props === null ? null : limitRecoveryScheduleState({ ...props, resetPassed }).displayAt;
  const displayPassed = useDeadlinePassed(parseEpochMs(displayAt));
  if (props === null) return null;
  return usageLimitRecoveryBannerItem({ ...props, resetPassed, displayPassed }, resolve);
}

function usageLimitRecoveryBannerItem(
  props: RecoveryProps,
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const { runId, errorCode, timestampFormat } = props;
  const { resetAt, canSchedule, canScheduleRetry, scheduled, resumes, displayAt } =
    limitRecoveryScheduleState(props);
  const isRetry = resetAt !== props.providerResetAt;
  const resetAtMs = parseEpochMs(resetAt);
  const displayAtMs = parseEpochMs(displayAt);
  const resetPassed = props.resetPassed ?? (resetAtMs !== null && resetAtMs <= Date.now());
  const displayPassed = props.displayPassed ?? (displayAtMs !== null && displayAtMs <= Date.now());
  const workspaceLimit = errorCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const chatGptLimit = workspaceLimit || errorCode === CHATGPT_USAGE_LIMIT_CODE;
  const recoveryActions = canSchedule ? (
    <RecoveryActions
      key={`${runId}:${resetAt}`}
      {...props}
      resetAt={resetAt}
      manual={props.providerResetAt === null}
    />
  ) : null;
  const scheduleAction =
    canScheduleRetry && props.onScheduleRetry ? (
      <ScheduleRetryAction
        onScheduleRetry={props.onScheduleRetry}
        scheduled={scheduled}
        keepSnooze={
          limitRecoveryOwnsSnooze({
            runId,
            resetAt,
            recovery: props.recovery,
            snoozedUntil: props.snoozedUntil,
          }) && !resetPassed
        }
        retryPresets={props.retryPresets ?? []}
      />
    ) : null;
  const actions =
    recoveryActions !== null || scheduleAction !== null ? (
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1">
        {recoveryActions}
        {scheduleAction}
      </span>
    ) : null;
  const resumesUpcoming = resumes && !displayPassed;
  const shownAt = resumesUpcoming ? displayAt : resetAt;
  const formattedTime = shownAt
    ? formatUpcomingTimestamp(shownAt, timestampFormat, undefined, undefined, resolve)
    : null;
  // Without a provider reset, the time shown is the retry time the user chose.
  const resetDescription =
    isRetry && displayPassed
      ? resolve(msg("Waiting to retry"))
      : formattedTime !== null
        ? resumesUpcoming
          ? resolve(msg`Resumes ${{ time: formattedTime }}`)
          : props.providerResetAt === null
            ? resolve(msg`Scheduled ${{ time: formattedTime }}`)
            : resetPassed
              ? resolve(msg`Reset ${{ time: formattedTime }}`)
              : resolve(msg`Resets ${{ time: formattedTime }}`)
        : scheduleAction
          ? resolve(msg("Reset time unavailable; retry manually or choose a retry time"))
          : resolve(msg("Reset time unavailable; retry manually"));
  if (!chatGptLimit) {
    return {
      id: `usage-limit-recovery:${runId}`,
      variant: "warning",
      group: "environment",
      icon: <GaugeIcon />,
      title: resolve(msg("Usage limit reached")),
      description: resetDescription,
      actions,
    };
  }
  // OpenAI's partner guidelines specify this ChatGPT notice and its actions.
  return {
    id: `usage-limit-recovery:${runId}`,
    variant: "warning",
    group: "environment",
    icon: <OpenAI aria-hidden="true" />,
    title: resolve(msg("ChatGPT usage limit reached")),
    description: workspaceLimit
      ? resolve(
          msg("You've reached your workspace's limit for using your ChatGPT plan in other apps."),
        )
      : resetDescription,
    actions: (
      <>
        {workspaceLimit && isRetry && resumes ? (
          <span className="text-muted-foreground">{resetDescription}</span>
        ) : null}
        {actions}
        {workspaceLimit ? (
          <Button size="xs" variant="ghost" onClick={copyAdminRequest}>
            <T>Copy request for admin</T>
          </Button>
        ) : (
          <ChatGptUsageButton size="xs" variant="ghost" />
        )}
      </>
    ),
  };
}

function RecoveryActions({
  runId,
  resetAt,
  recovery,
  snoozedUntil,
  onChange,
  manual,
}: RecoveryProps & { manual: boolean }) {
  const m = useMessages();
  const gt = useGT();
  const [pendingAction, setPendingAction] = useState<"resume" | "snooze" | null>(null);
  const pending = pendingAction !== null;

  const scheduled =
    recovery?.runId === runId && recovery.resetAt === resetAt && recovery.autoResume;
  // The server leaves snoozedUntil in place after the timer wakes the thread,
  // so a snooze whose reset has passed is no longer active.
  const resetPassed = useDeadlinePassed(resetAt === null ? null : Date.parse(resetAt));
  const snoozed =
    limitRecoveryOwnsSnooze({ runId, resetAt, recovery, snoozedUntil }) && !resetPassed;
  async function toggle(action: "resume" | "snooze") {
    if (resetAt === null) return;
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not snooze thread")),
        description: m(msg("The reset time has passed. Retry the thread manually.")),
      });
      // The deadline timer can lag after a throttled tab or sleep; disable now.
      deadlineStore(Date.parse(resetAt)).refresh();
      return;
    }
    setPendingAction(action);
    try {
      await onChange({
        runId,
        resetAt,
        ...(action === "resume" ? { autoResume: !scheduled } : { snooze: !snoozed }),
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title:
          action === "resume"
            ? m(msg("Could not change auto-resume"))
            : m(msg("Could not snooze thread")),
        description: thrownErrorMessage(cause, m) ?? m(msg("An error occurred.")),
      });
    }
    setPendingAction(null);
  }
  // Inline errors would widen the actions column and crush the title.
  return (
    <>
      <InlineButton touchTarget="padded" disabled={pending} onClick={() => void toggle("resume")}>
        {pendingAction === "resume"
          ? gt`Saving...`
          : scheduled
            ? gt`Cancel auto-resume`
            : resetPassed
              ? gt`Resume now`
              : gt`Resume at reset`}
      </InlineButton>
      <InlineButton
        touchTarget="padded"
        disabled={pending || (!snoozed && resetPassed)}
        onClick={() => void toggle("snooze")}
      >
        {pendingAction === "snooze"
          ? gt`Saving...`
          : snoozed
            ? gt`Wake now`
            : manual
              ? gt`Snooze until retry`
              : gt`Snooze until reset`}
      </InlineButton>
    </>
  );
}

function ScheduleRetryAction({
  retryPresets,
  onScheduleRetry,
  scheduled,
  keepSnooze,
}: Required<Pick<RecoveryProps, "retryPresets" | "onScheduleRetry">> & {
  keepSnooze: boolean;
  scheduled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  async function schedule(retryAt: string) {
    setPending(true);
    try {
      await onScheduleRetry(retryAt, keepSnooze);
      setOpen(false);
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not schedule retry")),
        description: thrownErrorMessage(cause, m) ?? m(msg("An error occurred.")),
      });
    }
    setPending(false);
  }
  const concretePresets = retryPresets.filter((preset) => !isIndefiniteSnooze(preset.snoozedUntil));
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger render={<InlineButton touchTarget="padded" disabled={pending} />}>
        {pending ? gt`Scheduling…` : scheduled ? gt`Reschedule` : gt`Schedule retry`}
      </MenuTrigger>
      <MenuPopup aria-label={gt`Schedule retry`} side="top" align="end">
        <MenuGroup>
          <MenuGroupLabel>
            <T>Retry this thread</T>
          </MenuGroupLabel>
          {/* A retry needs a concrete time, so the indefinite snooze is not offered. */}
          {concretePresets.map((preset) => (
            <MenuItem
              key={preset.id}
              disabled={pending}
              onClick={() => void schedule(preset.snoozedUntil)}
            >
              {preset.label}
              <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
            </MenuItem>
          ))}
        </MenuGroup>
        {concretePresets.length > 0 ? <MenuSeparator /> : null}
        <MenuItem
          disabled={pending}
          onClick={() => {
            void requestCustomSnooze("retry").then((choice) => {
              if (choice) void schedule(choice.snoozedUntil);
            });
          }}
        >
          <T>Custom time…</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
