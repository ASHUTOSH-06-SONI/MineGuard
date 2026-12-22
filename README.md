# MineGuard Command Center

The pixel dashboard shows live ESP32 helmet telemetry and includes a separate scenario simulator. The FastAPI service also provides the original worker, hazard, and route APIs.

## Run locally

From the repository root:

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn src.backend.main:app --host 0.0.0.0 --port 8080
```

Open `http://localhost:8080/` for live telemetry or `http://localhost:8080/?mode=demo` for simulation. The live dashboard follows the first helmet it receives. Use `/?device=helmet-01` to select a specific helmet. The demo runs entirely in the browser.

## Connect an ESP32

Set `MINEGUARD_HELMET_API_KEY` on the base station and send the same value in the helmet's `x-api-key` header. The server also recognizes the uploaded server's `API_KEY` setting. For a private development network, `MINEGUARD_ALLOW_UNAUTHENTICATED_READINGS=1` enables keyless writes when no key is configured. Ingest is disabled by default.

Point the helmet's HTTP POST at `http://<base-station-LAN-IP>:8080/api/readings` with `Content-Type: application/json`. The dashboard's **ESP32 JSON** button shows an example packet. Gas values are raw 12-bit ADC counts. A missing gas or environment measurement can be sent as `null`. Send `hr_valid` and `spo2_valid` as booleans, and provide the corresponding positive reading when valid. Use the firmware's `level_name` of `SAFE`, `WARNING`, `DANGER`, or `CRITICAL`.

- `POST /api/readings` accepts helmet packets up to 100 KiB.
- `GET /api/latest` returns `{ "empty": true }` or the latest packet with the server's receipt time and packet age in milliseconds. It accepts an optional `device_id` query parameter.
- `GET /api/helmet/history` returns up to 500 accepted packets, oldest first, and accepts `device_id` and `limit`.

The live dashboard shows **DANGER** when the helmet reports `DANGER` or `CRITICAL`, a manual emergency button is active, an existing raw gas danger limit is reached, or the firmware reports a sensor or fusion danger. Existing helmets can keep sending `sos`. The optional boolean fields below let the firmware report each cause separately:

- `buzzer_pressed` reports the manual emergency button. The sketch should keep sending the active alert until it is cleared so the dashboard can see a brief press.
- `threshold_danger` reports that any sensor met its firmware danger criterion.
- `fusion_danger` reports that the firmware's fusion score reached its configured danger cutoff.

The optional `gas_limits` object supplies the helmet's raw ADC warning and danger limits. Its `co`, `ch4`, and `nh3` entries each contain `warn` and `danger`. The dashboard uses those values for the gas cards and Danger alert when the packet supplies them.

When the connection fails or the last packet is at least 10 seconds old, the dashboard hides current readings and shows the last known status, including any danger alert. The demo runs separately.

For a live deployment, serve the dashboard and API together from a base station with a persistent SQLite volume. Set `MINEGUARD_DB_PATH` to a file on that volume. The read endpoints expose helmet telemetry to dashboard viewers, so restrict access to the base station or its proxy. The checked-in Vercel configuration serves the dashboard and routes API calls but provides no shared persistent SQLite volume across instances.

## Connect an ESP32 over USB

For the supplied MineGuard monitor and its existing wiring, open `firmware/MineGuardUSB/MineGuardUSB.ino` in Arduino IDE and select the ESP32 board and port you already use. The sketch uses the Adafruit DHT sensor library, Adafruit Unified Sensor, and the SparkFun MAX3010x Pulse and Proximity Sensor Library. Set `DEVICE_ID` to a unique value if you run more than one helmet.

This sketch sends a JSON reading each second at 115200 baud alongside the readable reports. It withholds gas values until the first sample after the original 60-second warm-up. It preserves the local buzzer behavior and keeps a brief SOS press active in dashboard telemetry for at least five seconds. The supplied sketch's overall status is the highest sensor severity. It does not calculate an independent numeric fusion score.

Run the USB bridge on the laptop with the ESP32 plugged in, even when viewing a hosted dashboard. Use a USB data cable. If you have a different sketch, print one complete MineGuard JSON object per line to its USB serial port and match the bridge's baud rate to the sketch.

Install the bridge and list the ports with the board plugged in:

```bash
pip install -r requirements-usb.txt
python -m src.backend.usb_bridge --list-ports
```

Run the base station and set its existing `MINEGUARD_HELMET_API_KEY` in the bridge terminal. Replace `VID:PID` below with the board's USB ID from the port list.

```bash
python -m src.backend.usb_bridge --usb-id VID:PID
```

The bridge waits for the matching board and reconnects when it is plugged in again. If several adapters have the same USB ID, add `--usb-serial SERIAL` or select the listed port directly with `--port PORT`. Close Arduino Serial Monitor before starting the bridge if it has the port open.

Open the local dashboard at `http://localhost:8080/`. For the MineGuard Netlify dashboard, run the bridge with `--server https://mineguard-650x.onrender.com` and use the ingest key configured on that Render service. The terminal reports when the base station accepts readings. Use one upload path per helmet to avoid duplicate packets. The dashboard shows received readings and applies its existing stale-data behavior when transmission stops.

## Existing API

The health, workers, alerts, mine topology, worker history, worker risk, scenario replay, route replanning, and `/ws/dashboard` routes remain available. `/api/history` still returns worker history. Raw helmet measurements are stored in their own table and do not feed the existing worker risk or routing calculations.

## Tests

```bash
pip install pytest httpx
python -m pytest -q
```

The browser regression test uses fixture packets and needs no running server:

```bash
npm install --no-save --package-lock=false playwright@1.58.2
npx playwright install chromium
node --test tests/dashboard.browser.cjs
```

The dashboard CSS is checked in. To rebuild it after changing styles or utility classes:

```bash
npx --yes tailwindcss@3.4.17 -i src/frontend/styles.css -o public/assets/styles.css --content './public/**/*.{html,js}'
```

## Netlify dashboard

Netlify stages the checked-in `public/` assets from its frontend build directory. Production and Deploy Previews forward `/api/latest` and `/api/helmet/history` to the Render backend at `mineguard-650x.onrender.com`. Send readings directly to the FastAPI base station. The dashboard shows **Waiting for helmet** when the service has no readings and **Base station unreachable** when it cannot read the API. Demo mode runs entirely in the browser.
