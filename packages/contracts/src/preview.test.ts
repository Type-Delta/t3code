import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { PreviewAutomationResponse, PreviewAutomationStreamEvent } from "./previewAutomation.ts";

const decodeStreamEvent = Schema.decodeUnknownSync(PreviewAutomationStreamEvent);
const decodeResponse = Schema.decodeSync(PreviewAutomationResponse);
const decodeUnknownResponse = Schema.decodeUnknownSync(PreviewAutomationResponse);

describe("preview automation acknowledgement compatibility", () => {
  it("preserves the negotiated capability and the started response across the wire", () => {
    const connected = {
      type: "connected",
      connectionId: "connection-1",
      supportsRequestAcknowledgement: true,
    };
    expect(decodeStreamEvent(connected)).toEqual(connected);
    const started = {
      clientId: "client-1",
      connectionId: "connection-1",
      requestId: "request-1",
      phase: "started",
      ok: true,
    };
    expect(decodeUnknownResponse(started)).toEqual(started);
  });

  it("accepts connections and final responses from older clients", () => {
    const connected = { type: "connected", connectionId: "connection-1" };
    expect(decodeStreamEvent(connected)).toEqual(connected);
    const completed = {
      clientId: "client-1",
      connectionId: "connection-1",
      requestId: "request-1",
      ok: true,
      result: { available: true },
    };
    expect(decodeResponse(completed)).toEqual(completed);
  });
});
