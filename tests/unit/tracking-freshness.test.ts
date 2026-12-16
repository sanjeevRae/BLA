import { describe, expect, it, vi } from "vitest";

import { TRACKING_CONFIG_DEFAULTS } from "@/lib/tracking/config";
import {
  TrackingEngine,
  type GeoFix,
  type GeolocationLike,
  type OutgoingPing,
} from "@/lib/tracking/client-engine";
import {
  accuracyState,
  computeCadenceFreshness,
  effectiveFutureToleranceSeconds,
  effectiveMaxAccuracyMeters,
  formatAccuracy,
  freshWithinSeconds,
  isStationary,
  positionAgeSeconds,
} from "@/server/services/tracking-freshness";

/**
 * Team E — GPS freshness/accuracy rules: cadence-matched Fresh
 * windows, recordedAt-age honesty, accuracy caps/flags, stationary
 * evidence, and the client engine's heartbeat/accuracy behaviour.
 */

const config = TRACKING_CONFIG_DEFAULTS;
const NOW = new Date("2026-12-16T06:00:00.000Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);

function freshness(input: {
  trackingType?: string;
  stationary?: boolean;
  recordedAgoSeconds: number;
  receivedAgoSeconds?: number;
  sessionStatus?: string;
}) {
  return computeCadenceFreshness({
    sessionStatus: input.sessionStatus ?? "ACTIVE",
    trackingType: input.trackingType ?? "DELIVERY",
    stationary: input.stationary ?? false,
    lastRecordedAt: ago(input.recordedAgoSeconds),
    lastReceivedAt: ago(input.receivedAgoSeconds ?? input.recordedAgoSeconds),
    now: NOW,
    config,
  });
}

describe("cadence-matched freshness thresholds", () => {
  it("fresh windows are cadence + 60s grace (rider 150 / linehaul 240 / stationary 600)", () => {
    expect(freshWithinSeconds({ trackingType: "DELIVERY", stationary: false, config })).toBe(210);
    expect(freshWithinSeconds({ trackingType: "PICKUP", stationary: false, config })).toBe(210);
    expect(freshWithinSeconds({ trackingType: "LINEHAUL", stationary: false, config })).toBe(300);
    expect(freshWithinSeconds({ trackingType: "DELIVERY", stationary: true, config })).toBe(660);
  });

  it("moving rider: fresh at cadence, delayed after, stale after delayed window", () => {
    expect(freshness({ recordedAgoSeconds: 150 })).toBe("FRESH");
    expect(freshness({ recordedAgoSeconds: 210 })).toBe("FRESH");
    expect(freshness({ recordedAgoSeconds: 400 })).toBe("DELAYED");
    expect(freshness({ recordedAgoSeconds: 901 })).toBe("STALE");
  });

  it("linehaul gets its longer cadence", () => {
    expect(freshness({ trackingType: "LINEHAUL", recordedAgoSeconds: 290 })).toBe("FRESH");
    expect(freshness({ trackingType: "DELIVERY", recordedAgoSeconds: 290 })).toBe("DELAYED");
  });

  it("stationary heartbeat cycle is not permanently Delayed", () => {
    // Just before the next 600s heartbeat the position is still Fresh.
    expect(freshness({ stationary: true, recordedAgoSeconds: 599 })).toBe("FRESH");
    expect(freshness({ stationary: true, recordedAgoSeconds: 660 })).toBe("FRESH");
    expect(freshness({ stationary: true, recordedAgoSeconds: 900 })).toBe("DELAYED");
    expect(freshness({ stationary: true, recordedAgoSeconds: 1400 })).toBe("STALE");
  });

  it("non-active sessions are Offline regardless of age", () => {
    expect(freshness({ recordedAgoSeconds: 10, sessionStatus: "PAUSED" })).toBe("OFFLINE");
    expect(freshness({ recordedAgoSeconds: 10, sessionStatus: "ENDED" })).toBe("OFFLINE");
  });
});

describe("recordedAt age honesty", () => {
  it("hours-old first fix received just now is not Fresh", () => {
    expect(
      freshness({ recordedAgoSeconds: 3 * 3600, receivedAgoSeconds: 0 }),
    ).toBe("STALE");
    expect(
      freshness({ recordedAgoSeconds: 600, receivedAgoSeconds: 0 }),
    ).toBe("DELAYED");
  });

  it("future recordedAt cannot mint freshness beyond receipt", () => {
    const age = positionAgeSeconds({
      lastRecordedAt: new Date(NOW.getTime() + 4 * 60_000),
      lastReceivedAt: ago(120),
      now: NOW,
    });
    expect(age).toBe(120);
  });

  it("position age is never negative and null without a position", () => {
    expect(
      positionAgeSeconds({ lastRecordedAt: ago(-60), lastReceivedAt: NOW, now: NOW }),
    ).toBe(0);
    expect(
      positionAgeSeconds({ lastRecordedAt: null, lastReceivedAt: NOW, now: NOW }),
    ).toBeNull();
  });
});

describe("accuracy caps and flags", () => {
  it("flags >1km as LOW, 1km exactly as OK", () => {
    expect(accuracyState(18)).toBe("OK");
    expect(accuracyState(1_000)).toBe("OK");
    expect(accuracyState(1_001)).toBe("LOW");
    expect(accuracyState(9_999)).toBe("LOW");
  });

  it("hard caps: reject >10km and future >5min even if config loosens", () => {
    const loose = {
      ...config,
      maxAccuracyMeters: 100_000,
      futureTimestampToleranceSeconds: 3600,
    };
    expect(effectiveMaxAccuracyMeters(loose)).toBe(10_000);
    expect(effectiveFutureToleranceSeconds(loose)).toBe(300);
    const tight = { ...config, maxAccuracyMeters: 500, futureTimestampToleranceSeconds: 60 };
    expect(effectiveMaxAccuracyMeters(tight)).toBe(500);
    expect(effectiveFutureToleranceSeconds(tight)).toBe(60);
  });

  it("formats accuracy honestly in km above 1km", () => {
    expect(formatAccuracy(18)).toBe("±18 m");
    expect(formatAccuracy(2_500)).toBe("±2.5 km");
  });
});

describe("stationary evidence", () => {
  const ping = (over: Partial<Parameters<typeof isStationary>[0]["latest"] & object> = {}) => ({
    latitude: 27.7,
    longitude: 85.3,
    speedMetersPerSecond: null,
    recordedAt: ago(600),
    receivedAt: ago(600),
    ...over,
  });

  it("speed at/below 0.5 m/s is stationary; moving speed is not", () => {
    expect(
      isStationary({ latest: ping({ speedMetersPerSecond: 0 }), previous: null, snapshot: null, trackingType: "DELIVERY", config }),
    ).toBe(true);
    expect(
      isStationary({ latest: ping({ speedMetersPerSecond: 8 }), previous: null, snapshot: null, trackingType: "DELIVERY", config }),
    ).toBe(false);
  });

  it("heartbeat touch (snapshot received after latest ping, same coords) is stationary", () => {
    expect(
      isStationary({
        latest: ping(),
        previous: null,
        snapshot: { latitude: 27.7, longitude: 85.3, lastReceivedAt: ago(5) },
        trackingType: "DELIVERY",
        config,
      }),
    ).toBe(true);
  });

  it("jitter within movement threshold across a cadence is stationary; real movement is not", () => {
    const previous = ping({ recordedAt: ago(1200), receivedAt: ago(1200) });
    expect(
      isStationary({ latest: ping({ latitude: 27.7001 }), previous, snapshot: null, trackingType: "DELIVERY", config }),
    ).toBe(true);
    expect(
      isStationary({ latest: ping({ latitude: 27.71 }), previous, snapshot: null, trackingType: "DELIVERY", config }),
    ).toBe(false);
  });

  it("no ping evidence is moving (stricter window)", () => {
    expect(
      isStationary({ latest: null, previous: null, snapshot: null, trackingType: "DELIVERY", config }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Client engine: heartbeat fresh fix + accuracy guard
// ---------------------------------------------------------------------------

const CLIENT_CONFIG = {
  minPingIntervalSeconds: 30,
  movingIntervalSeconds: { PICKUP: 150, DELIVERY: 150, LINEHAUL: 240 },
  stationaryHeartbeatSeconds: 600,
  movementThresholdMeters: 25,
  freshWithinSeconds: 300,
  delayedWithinSeconds: 900,
};

const fix = (over: Partial<GeoFix> = {}): GeoFix => ({
  latitude: 27.7,
  longitude: 85.3,
  accuracyMeters: 10,
  speedMetersPerSecond: null,
  headingDegrees: null,
  recordedAt: 0,
  ...over,
});

const drain = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("client engine accuracy + heartbeat", () => {
  it("never sends accuracy worse than 10km; surfaces a location problem", async () => {
    const sent: OutgoingPing[] = [];
    const events: string[] = [];
    const engine = new TrackingEngine({
      geolocation: null,
      sendPing: async (ping) => {
        sent.push(ping);
        return { ok: true, deduplicated: false };
      },
      now: () => 1_000_000,
      onEvent: (e) => events.push(e.type),
    });
    engine.attach({ sessionId: "s1", trackingType: "DELIVERY", config: CLIENT_CONFIG });
    engine.handleFix(fix({ accuracyMeters: 25_000, recordedAt: 1_000_000 }));
    await drain();
    expect(sent).toHaveLength(0);
    expect(events).toContain("geo-error");
    // A usable low-accuracy fix (2.5km) still sends — flagged server-side.
    engine.handleFix(fix({ accuracyMeters: 2_500, recordedAt: 1_000_000 }));
    await drain();
    expect(sent).toHaveLength(1);
    expect(sent[0].accuracyMeters).toBe(2_500);
  });

  it("clamps a fast device clock to now on send", async () => {
    const sent: OutgoingPing[] = [];
    const engine = new TrackingEngine({
      geolocation: null,
      sendPing: async (ping) => {
        sent.push(ping);
        return { ok: true, deduplicated: false };
      },
      now: () => 1_000_000,
    });
    engine.attach({ sessionId: "s1", trackingType: "DELIVERY", config: CLIENT_CONFIG });
    engine.handleFix(fix({ recordedAt: 1_000_000 + 30 * 60_000 }));
    await drain();
    expect(sent[0].recordedAt).toBe(new Date(1_000_000).toISOString());
  });

  it("stationary heartbeat tick requests a fresh fix instead of resending the stale one", async () => {
    let nowMs = 0;
    let tick: (() => void) | null = null;
    const sent: OutgoingPing[] = [];
    const getCurrentPosition = vi.fn(
      (success: (f: GeoFix) => void) => {
        success(fix({ recordedAt: nowMs }));
      },
    );
    const geo: GeolocationLike = {
      watchPosition: () => 1,
      clearWatch: () => {},
      getCurrentPosition,
    };
    const engine = new TrackingEngine({
      geolocation: geo,
      sendPing: async (ping) => {
        sent.push(ping);
        return { ok: true, deduplicated: true };
      },
      now: () => nowMs,
      setIntervalFn: (cb) => {
        tick = cb;
        return 1;
      },
      clearIntervalFn: () => {},
    });
    engine.attach({ sessionId: "s1", trackingType: "DELIVERY", config: CLIENT_CONFIG });
    engine.startWatch();
    engine.handleFix(fix({ recordedAt: 0 }));
    await drain();
    expect(sent).toHaveLength(1);
    // 600s later: heartbeat due, latest fix is 600s old.
    nowMs = 600_000;
    tick!();
    await drain();
    expect(getCurrentPosition).toHaveBeenCalled();
    expect(sent).toHaveLength(2);
    // The heartbeat carried the FRESH recordedAt, not the stale fix.
    expect(sent[1].recordedAt).toBe(new Date(600_000).toISOString());
    engine.detach();
  });
});
