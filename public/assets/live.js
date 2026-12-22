export const ADC_MAX = 4095;
export const RAW_THRESHOLDS = {
  mq7: { field: "co", label: "CO", warn: 1200, critical: 3000 },
  mq4: { field: "ch4", label: "CH₄", warn: 1000, critical: 2800 },
  mq135: { field: "nh3", label: "NH₃", warn: 1200, critical: 3000 },
};
export const HELMET_PACKET_EXAMPLE = {
  device_id: "helmet-01",
  uptime_ms: 12400,
  gas: { co: 1260, ch4: 480, nh3: 370 },
  vitals: { bpm: null, spo2: null, hr_valid: false, spo2_valid: false, finger: false },
  env: { temp: 26.5, humidity: 58 },
  level_name: "WARNING",
  reason: "CO warning",
  sos: false,
  buzzer_pressed: false,
  threshold_danger: false,
  fusion_danger: false,
  strapped: true,
};

const POLL_MS = 1000;
const STALE_MS = 10000;
const LEVELS = new Set(["SAFE", "WARNING", "DANGER", "CRITICAL"]);

function isReading(packet) {
  return packet && Number.isSafeInteger(packet.reading_id)
    && typeof packet.device_id === "string" && LEVELS.has(packet.level_name)
    && packet.gas && packet.env && packet.vitals
    && ["co", "ch4", "nh3"].every((gas) => {
      const value = packet.gas[gas];
      return value === null || (Number.isInteger(value) && value >= 0 && value <= ADC_MAX);
    })
    && ["temp", "humidity"].every((key) => packet.env[key] === null || Number.isFinite(packet.env[key]))
    && (!packet.vitals.hr_valid || Number.isFinite(packet.vitals.bpm))
    && (!packet.vitals.spo2_valid || Number.isFinite(packet.vitals.spo2));
}

async function readJson(path) {
  const response = await fetch(path, {
    cache: "no-store",
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error(`Telemetry request failed (${response.status})`);
  return response.json();
}

export function watchHelmet(initialDevice, onUpdate) {
  let deviceId = initialDevice;
  let lastReading = null;
  let ageAtPoll = null;
  let pollStartedAt = 0;
  let connected = null;
  let chartReadings = [];

  function publish() {
    const age = ageAtPoll === null ? null : ageAtPoll + performance.now() - pollStartedAt;
    const fresh = connected === true && age !== null && age < STALE_MS;
    onUpdate({ deviceId, lastReading, age, fresh, connected, chartReadings });
  }

  function remember(readings) {
    const packets = new Map(chartReadings.map((packet) => [packet.reading_id, packet]));
    for (const packet of readings) {
      if (isReading(packet) && packet.device_id === deviceId) packets.set(packet.reading_id, packet);
    }
    chartReadings = [...packets.values()].sort((a, b) => a.reading_id - b.reading_id).slice(-30);
  }

  async function loadHistory() {
    try {
      const query = new URLSearchParams({ device_id: deviceId, limit: "30" });
      const readings = await readJson(`/api/helmet/history?${query}`);
      if (Array.isArray(readings)) remember(readings);
      publish();
    } catch {
      // Latest readings still populate the trend when history is unavailable.
    }
  }

  async function poll() {
    const start = performance.now();
    try {
      const query = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : "";
      const packet = await readJson(`/api/latest${query}`);
      if (packet?.empty === true) {
        ageAtPoll = null;
      } else {
        if (!isReading(packet) || (deviceId && packet.device_id !== deviceId)) {
          throw new Error("Invalid helmet packet");
        }
        deviceId = packet.device_id;
        const firstReading = lastReading === null;
        const previousAge = packet.reading_id === lastReading?.reading_id && ageAtPoll !== null
          ? ageAtPoll + start - pollStartedAt
          : 0;
        lastReading = packet;
        ageAtPoll = Number.isFinite(packet.age_ms) && packet.age_ms >= 0
          ? Math.max(previousAge, packet.age_ms)
          : null;
        pollStartedAt = start;
        if (chartReadings.at(-1)?.reading_id !== packet.reading_id) remember([packet]);
        if (firstReading) void loadHistory();
      }
      connected = true;
    } catch {
      connected = false;
    }
    publish();
    setTimeout(poll, POLL_MS);
  }

  publish();
  document.addEventListener("visibilitychange", publish);
  setInterval(publish, POLL_MS);
  void poll();
}
