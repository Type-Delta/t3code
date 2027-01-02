import { type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useStableCallback } from "../hooks/useStableCallback";
import { attachSidebarTree } from "../lib/sidebarTree";
import { createSidebarListMotion } from "./Sidebar.motion";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";
import { type SensorProps } from "@dnd-kit/core";
import { getOwnerDocument, getWindow } from "@dnd-kit/utilities";
import { isPressMove } from "../lib/pressPointer";

type Options = {
  distance: number;
  /** The handle is `touch-none`: the browser never scrolls with a finger that starts there. */
  touchNone?: boolean;
  /**
   * Start only on a second move in a row past `distance`. In macOS fullscreen on a second display,
   * Electron follows a press near the top edge with one move far from the pointer (electron#55100).
   */
  ignoreLoneMove?: boolean;
  onAttach: (sensor: SidebarPointerSensor) => void;
  onFinish: (started: boolean) => void;
  /** Return true when the move is handled by an external drag destination. */
  onMove?: (point: { x: number; y: number }) => boolean;
  /** Report coordinates to split-view drop targets while the pointer is moving. */
  onSplitMove?: (active: string, point: { x: number; y: number }) => void;
  /** Return true when a split-view target consumed the release. */
  onRelease?: (active: string, point: { x: number; y: number }) => boolean;
  onCancelDrag?: () => void;
  /** Return true when the release was consumed elsewhere, so the sort is cancelled. */
  onDrop?: (point: { x: number; y: number }) => boolean;
  commitReleasePosition?: boolean;
};

// A browser that scrolls with a finger takes it over after about 15px and cancels the pointer. Safari
// can send two more moves before that, also when the page was busy, so a drag waits for a few more.
const TOUCH_SLOP = 16;
const TOUCH_MOVES_BEFORE_DRAG = 4;

export class SidebarPointerSensor {
  static activators = [
    {
      eventName: "onPointerDown" as const,
      handler: ({ nativeEvent }: ReactPointerEvent) =>
        nativeEvent.isPrimary && nativeEvent.button === 0,
    },
  ];
  autoScrollEnabled = true;
  private phase: "pending" | "dragging" | "finished" = "pending";
  private movesPastSlop = 0;
  private movesPastDistance = 0;
  private readonly pointer: PointerEvent;
  private readonly document: Document;
  private readonly window: Window;
  private readonly captureTarget: Element | null;

  constructor(private readonly props: Omit<SensorProps<Options>, "activeNode" | "context">) {
    this.pointer = props.event as PointerEvent;
    this.document = getOwnerDocument(this.pointer.target);
    this.window = getWindow(this.pointer.target);
    const target = this.pointer.target;
    this.captureTarget =
      target !== null && typeof (target as Element).setPointerCapture === "function"
        ? (target as Element)
        : null;
    try {
      this.captureTarget?.setPointerCapture(this.pointer.pointerId);
    } catch {
      // The browser throws when the pointer is already gone; the listeners below still end the drag.
    }
    this.document.addEventListener("pointermove", this.move, { passive: false, capture: true });
    this.document.addEventListener("pointerup", this.end, { capture: true });
    this.document.addEventListener("pointercancel", this.pointerCancel, { capture: true });
    // Pointer capture normally keeps these events on the initiating element,
    // including when the pointer leaves the sidebar. Keep a window fallback
    // for browsers and embedded documents that do not honor capture.
    this.window.addEventListener("pointerup", this.end, { capture: true });
    this.window.addEventListener("pointercancel", this.pointerCancel, { capture: true });
    this.document.addEventListener("keydown", this.keydown, { capture: true });
    this.document.addEventListener("visibilitychange", this.visibilityChange);
    this.window.addEventListener("blur", this.cancel);
    this.window.addEventListener("pagehide", this.cancel);
    this.window.addEventListener("resize", this.cancel);
    this.document.addEventListener("dragstart", this.preventDefault);
    this.document.addEventListener("contextmenu", this.preventDefault);
    props.options.onAttach(this);
    props.onPending(props.active, { distance: props.options.distance }, this.coordinates());
  }

  private coordinates = () => ({ x: this.pointer.clientX, y: this.pointer.clientY });
  private preventDefault = (event: Event) => event.preventDefault();
  private clearClickSuppression = () => {
    this.document.removeEventListener("click", this.suppressClick, { capture: true });
    this.document.removeEventListener("pointerdown", this.clearClickSuppression, { capture: true });
  };
  private suppressClick = (event: MouseEvent) => {
    // Keyboard and assistive clicks have no click count; only the gesture's own click is dropped.
    if (event.detail === 0) return;
    event.stopPropagation();
    this.clearClickSuppression();
  };
  private clearSelection = () => this.document.getSelection()?.removeAllRanges();

  private move = (event: PointerEvent) => {
    if (this.phase === "finished" || !isPressMove(this.pointer, event)) return;
    const coordinates = { x: event.clientX, y: event.clientY };
    // Desktop can report release on the final move. A missed release must not apply a sweep.
    if ((event.buttons & 1) === 0) {
      if (this.phase === "pending" || this.props.options.commitReleasePosition)
        return this.end(event);
      this.props.options.onDrop?.(coordinates);
      return this.cancel();
    }
    if (this.phase === "pending") {
      const offset = {
        x: event.clientX - this.pointer.clientX,
        y: event.clientY - this.pointer.clientY,
      };
      const distance = Math.hypot(offset.x, offset.y);
      this.movesPastDistance =
        distance > this.props.options.distance ? this.movesPastDistance + 1 : 0;
      const starts =
        this.pointer.pointerType === "touch" && !this.props.options.touchNone
          ? distance > TOUCH_SLOP && ++this.movesPastSlop > TOUCH_MOVES_BEFORE_DRAG
          : this.movesPastDistance > (this.props.options.ignoreLoneMove ? 1 : 0);
      if (!starts) {
        this.props.onPending(
          this.props.active,
          { distance: this.props.options.distance },
          this.coordinates(),
          offset,
        );
        return;
      }
      this.phase = "dragging";
      this.document.addEventListener("click", this.suppressClick, { capture: true });
      this.document.addEventListener("selectionchange", this.clearSelection);
      this.clearSelection();
      this.props.onStart(this.coordinates());
      if (this.phase === "dragging") {
        this.props.options.onSplitMove?.(String(this.props.active), coordinates);
      }
      return;
    }
    if (this.phase === "dragging") {
      if (event.cancelable) event.preventDefault();
      // External destinations use this callback to suspend sidebar sorting,
      // but dnd-kit's move must still run so DragOverlay follows the pointer.
      this.props.options.onMove?.(coordinates);
      this.props.options.onSplitMove?.(String(this.props.active), coordinates);
      this.props.onMove(coordinates);
    }
  };

  private end = (event: PointerEvent) => {
    if (event.pointerId !== this.pointer.pointerId) return;
    let consumed = false;
    if (this.phase === "dragging") {
      const point = { x: event.clientX, y: event.clientY };
      consumed =
        this.props.options.onDrop?.(point) === true ||
        this.props.options.onRelease?.(String(this.props.active), point) === true;
      // A fast release can beat React's last pointermove commit. Measure the release before dnd-kit ends.
      if (!consumed && this.props.options.commitReleasePosition) {
        flushSync(() => this.props.onMove(point));
      }
    }
    this.finish(consumed);
  };
  private pointerCancel = (event: PointerEvent) => {
    if (event.pointerId === this.pointer.pointerId) this.cancel();
  };
  private keydown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    // A cancelled drag claims the key. An open sheet's dismissal ignores preventDefault, so the key
    // must not reach it either.
    if (this.phase === "dragging") {
      event.preventDefault();
      event.stopPropagation();
    }
    this.cancel();
  };
  private visibilityChange = () => {
    if (this.document.hidden) this.cancel();
  };
  cancel = () => this.finish(true);

  private finish(cancelled: boolean) {
    if (this.phase === "finished") return;
    const aborted = this.phase === "pending";
    this.phase = "finished";
    if (cancelled) this.props.options.onCancelDrag?.();
    this.document.removeEventListener("pointermove", this.move, { capture: true });
    this.document.removeEventListener("pointerup", this.end, { capture: true });
    this.document.removeEventListener("pointercancel", this.pointerCancel, { capture: true });
    this.window.removeEventListener("pointerup", this.end, { capture: true });
    this.window.removeEventListener("pointercancel", this.pointerCancel, { capture: true });
    this.document.removeEventListener("keydown", this.keydown, { capture: true });
    this.document.removeEventListener("visibilitychange", this.visibilityChange);
    this.window.removeEventListener("blur", this.cancel);
    this.window.removeEventListener("pagehide", this.cancel);
    this.window.removeEventListener("resize", this.cancel);
    this.document.removeEventListener("dragstart", this.preventDefault);
    this.document.removeEventListener("contextmenu", this.preventDefault);
    this.document.removeEventListener("selectionchange", this.clearSelection);
    if (
      this.captureTarget &&
      typeof this.captureTarget.hasPointerCapture === "function" &&
      this.captureTarget.hasPointerCapture(this.pointer.pointerId)
    ) {
      this.captureTarget.releasePointerCapture(this.pointer.pointerId);
    }
    // Cancellation can precede release by an arbitrary amount of time. Consume that release
    // click, or let a fresh pointerdown end suppression if release happened outside the
    // document.
    if (!aborted || cancelled) {
      this.document.addEventListener("click", this.suppressClick, { capture: true });
      this.document.addEventListener("pointerdown", this.clearClickSuppression, { capture: true });
    }
    try {
      // Release the preview before dnd-kit clears transforms; end/cancel events may be omitted before first
      // layout.
      this.props.options.onFinish(!aborted);
    } finally {
      if (aborted) this.props.onAbort(this.props.active);
      if (cancelled) this.props.onCancel();
      else this.props.onEnd();
    }
  }
}

export function useSidebarListRef(
  listRef: RefObject<HTMLUListElement | null>,
  motionRef: RefObject<ReturnType<typeof createSidebarListMotion> | null>,
  sensorRef: RefObject<SidebarPointerSensor | null>,
  shiftGuardRef?: RefObject<ReturnType<typeof createSidebarShiftGuard> | null>,
) {
  return useStableCallback((node: HTMLUListElement) => {
    listRef.current = node;
    const motion = createSidebarListMotion(node);
    motionRef.current = motion;
    motion.update(false);
    const shiftGuard = createSidebarShiftGuard(node);
    if (shiftGuardRef) shiftGuardRef.current = shiftGuard;
    const detachTree = attachSidebarTree(node);
    return () => {
      detachTree?.();
      sensorRef.current?.cancel();
      motion.dispose();
      shiftGuard.dispose();
      if (motionRef.current === motion) motionRef.current = null;
      if (shiftGuardRef?.current === shiftGuard) shiftGuardRef.current = null;
      if (listRef.current === node) listRef.current = null;
    };
  });
}
