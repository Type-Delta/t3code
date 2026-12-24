import { useId, useRef, useState } from "react";
import { T, useGT, useMessages } from "gt-react";
import { CalendarIcon } from "lucide-react";
import type { ScheduledMessageDeliveryMode } from "@t3tools/contracts/scheduledMessage";
import type { SnoozePresetSetting, TimestampFormat } from "@t3tools/contracts/settings";
import {
  localSnoozeDate,
  localSnoozeTime,
  pickSnoozePreset,
  resolveCustomSnooze,
  resolveSnoozePresets,
  type CustomSnoozeInput,
} from "@t3tools/client-runtime/state/thread-settled";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatShortTimestamp, weekStartsOn } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Calendar } from "../ui/calendar";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const CUSTOM = "custom";

export interface ScheduleMessageChoice {
  readonly sendAt: string;
  readonly deliveryMode: ScheduledMessageDeliveryMode;
}

function startOfLocalDay(ms: number) {
  const day = new Date(ms);
  day.setHours(0, 0, 0, 0);
  return day;
}

/** Picks when a composer message sends: a snooze preset, a date and time, or a duration. */
export function ScheduleMessageDialog(props: {
  readonly open: boolean;
  readonly busy: boolean;
  readonly snoozePresets: ReadonlyArray<SnoozePresetSetting>;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSchedule: (choice: ScheduleMessageChoice) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useFormattingLocale();
  const id = useId();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const today = startOfLocalDay(nowMs);
  const formatTime = (date: Date) =>
    formatShortTimestamp(date.toISOString(), props.timestampFormat);
  // A message needs a concrete time, so "Indefinitely" is left out.
  const presets = resolveSnoozePresets(
    new Date(nowMs),
    { presets: props.snoozePresets, formatTime, locale },
    resolve,
  ).filter((preset) => preset.id !== "indefinite");
  const [initial] = useState(() => new Date(Date.now() + 3_600_000));
  const [choice, setChoice] = useState<string | null>(null);
  const selected = choice ?? presets[0]?.id ?? CUSTOM;
  const [mode, setMode] = useState<CustomSnoozeInput["mode"]>("date");
  const [date, setDate] = useState(initial);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [time, setTime] = useState(localSnoozeTime(initial));
  const [amount, setAmount] = useState("30");
  const [unit, setUnit] = useState<"minutes" | "hours" | "days">("minutes");
  const [deliveryMode, setDeliveryMode] = useState<ScheduledMessageDeliveryMode>("steer");
  const [error, setError] = useState<string | null>(null);
  const amountInputRef = useRef<HTMLInputElement>(null);
  const unparsedAmounts = useRef(new Set<string>());

  const resolveSendAt = (): string | null => {
    const now = new Date();
    if (selected !== CUSTOM) {
      const preset = pickSnoozePreset({
        shown: presets,
        id: selected,
        now,
        presets: props.snoozePresets,
        formatTime,
        locale,
        resolve,
      });
      return preset && Date.parse(preset.snoozedUntil) > now.getTime() ? preset.snoozedUntil : null;
    }
    if (mode === "duration" && unparsedAmounts.current.has(amountInputRef.current?.value ?? "")) {
      setAmount("");
      return null;
    }
    return resolveCustomSnooze(
      mode === "date" ? { mode, date: localSnoozeDate(date), time } : { mode, amount, unit },
      now,
    );
  };

  return (
    <Dialog open={props.open} onOpenChange={(open) => !props.busy && props.onOpenChange(open)}>
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (props.busy) return;
            const sendAt = resolveSendAt();
            if (sendAt === null) {
              setError(
                selected === CUSTOM && mode === "duration"
                  ? gt`Enter a positive duration.`
                  : gt`Choose a valid date and time in the future.`,
              );
              return;
            }
            props.onSchedule({ sendAt, deliveryMode });
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Schedule message</T>
            </DialogTitle>
            <DialogDescription>
              <T>Choose when this message sends.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <RadioGroup
                aria-label={gt`Send time`}
                value={selected}
                onValueChange={(value) => {
                  if (typeof value === "string") setChoice(value);
                  setError(null);
                }}
              >
                <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border">
                  {presets.map((preset) => (
                    <label
                      key={preset.id}
                      className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-sm transition-colors hover:bg-accent/40 has-data-checked:bg-accent/70"
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <Radio value={preset.id} />
                        <span className="truncate font-medium text-foreground">{preset.label}</span>
                      </span>
                      {preset.whenLabel ? (
                        <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                          {preset.whenLabel}
                        </span>
                      ) : null}
                    </label>
                  ))}
                  <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-sm transition-colors hover:bg-accent/40 has-data-checked:bg-accent/70">
                    <span className="flex min-w-0 items-center gap-2.5">
                      <Radio value={CUSTOM} />
                      <span className="truncate font-medium text-foreground">
                        <T>Custom…</T>
                      </span>
                    </span>
                    <CalendarIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  </label>
                </div>
              </RadioGroup>
              {selected === CUSTOM ? (
                <div className="flex flex-col gap-4">
                  <ToggleGroup
                    aria-label={gt`Schedule type`}
                    className="w-full *:flex-1"
                    value={[mode]}
                    onValueChange={(next) => {
                      const value = next[0];
                      if (value === "date" || value === "duration") setMode(value);
                      setError(null);
                    }}
                  >
                    <Toggle value="date">
                      <T>Date and time</T>
                    </Toggle>
                    <Toggle value="duration">
                      <T>Duration</T>
                    </Toggle>
                  </ToggleGroup>
                  {mode === "date" ? (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="flex min-w-0 flex-col gap-2">
                        <Label htmlFor={`${id}-date`}>
                          <T context="calendar date">Date</T>
                        </Label>
                        <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
                          <PopoverTrigger
                            render={
                              <Button
                                id={`${id}-date`}
                                variant="outline"
                                className="w-full justify-between"
                              />
                            }
                          >
                            {date.toLocaleDateString(locale, {
                              month: "short",
                              day: "numeric",
                              year: "numeric",
                            })}
                            <CalendarIcon className="size-4 text-muted-foreground" />
                          </PopoverTrigger>
                          <PopoverPopup align="start" aria-label={gt`Choose send date`}>
                            <Calendar
                              mode="single"
                              required
                              selected={date}
                              defaultMonth={date}
                              {...(weekStartsOn === undefined ? {} : { weekStartsOn })}
                              disabled={{ before: today }}
                              onSelect={(next) => {
                                setDate(next);
                                setCalendarOpen(false);
                                setError(null);
                              }}
                            />
                          </PopoverPopup>
                        </Popover>
                      </div>
                      <Label className="flex min-w-0 flex-col items-stretch" htmlFor={`${id}-time`}>
                        <T context="time of day">Time</T>
                        <Input
                          nativeInput
                          id={`${id}-time`}
                          className="h-9 sm:h-8"
                          type="time"
                          required
                          value={time}
                          onChange={(event) => {
                            setTime(event.target.value);
                            setError(null);
                          }}
                        />
                      </Label>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <NumberField
                        key={locale ?? "system"}
                        id={`${id}-amount`}
                        min={0}
                        step="any"
                        {...(locale === undefined ? {} : { locale })}
                        value={amount === "" ? null : Number(amount)}
                        onValueChange={(value) => {
                          unparsedAmounts.current.clear();
                          setAmount(value === null ? "" : String(value));
                          setError(null);
                        }}
                      >
                        <Label htmlFor={`${id}-amount`}>
                          <T>Send in</T>
                        </Label>
                        <NumberFieldGroup>
                          <NumberFieldDecrement aria-label={gt`Decrease duration`} />
                          <NumberFieldInput
                            ref={amountInputRef}
                            required
                            onChange={(event) =>
                              unparsedAmounts.current.add(event.currentTarget.value)
                            }
                          />
                          <NumberFieldIncrement aria-label={gt`Increase duration`} />
                        </NumberFieldGroup>
                      </NumberField>
                      <Label className="flex min-w-0 flex-col items-stretch" htmlFor={`${id}-unit`}>
                        <T context="unit of time">Unit</T>
                        <Select
                          value={unit}
                          items={{ minutes: gt`Minutes`, hours: gt`Hours`, days: gt`Days` }}
                          onValueChange={(value) => {
                            if (value === "minutes" || value === "hours" || value === "days")
                              setUnit(value);
                            setError(null);
                          }}
                        >
                          <SelectTrigger id={`${id}-unit`} className="min-w-0">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="minutes">
                              <T>Minutes</T>
                            </SelectItem>
                            <SelectItem value="hours">
                              <T>Hours</T>
                            </SelectItem>
                            <SelectItem value="days">
                              <T>Days</T>
                            </SelectItem>
                          </SelectPopup>
                        </Select>
                      </Label>
                    </div>
                  )}
                </div>
              ) : null}
              <div className="flex items-center justify-between gap-4 rounded-lg border border-border px-3 py-2.5">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <label
                    htmlFor={`${id}-steer`}
                    className="cursor-pointer font-medium text-foreground text-sm"
                  >
                    <T>Steer if thread is running</T>
                  </label>
                  <p className="text-muted-foreground text-xs">
                    {deliveryMode === "steer" ? (
                      <T>Sends into the running turn instead of queueing.</T>
                    ) : (
                      <T>Queues behind the running turn until it finishes.</T>
                    )}
                  </p>
                </div>
                <Switch
                  id={`${id}-steer`}
                  checked={deliveryMode === "steer"}
                  onCheckedChange={(checked) => setDeliveryMode(checked ? "steer" : "queue")}
                />
              </div>
            </div>
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={props.busy}
              onClick={() => props.onOpenChange(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={props.busy}>
              <T>Schedule</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
