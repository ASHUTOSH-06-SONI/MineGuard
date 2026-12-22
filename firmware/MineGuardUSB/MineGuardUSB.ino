// ============================================================
// MineGuard - USB serial helmet monitor
// Prints a JSON telemetry line each second and a readable report every 3 seconds.
//
// Sensors : MQ-7 (CO) GPIO34, MQ-135 (NH3) GPIO35, MQ-4 (CH4) GPIO32,
//           DHT11 GPIO15, MPU6050 + MAX30102 on I2C (SDA 21, SCL 22)
// Outputs : active buzzer GPIO25, LED GPIO26
// Input   : SOS button GPIO13 (other leg to GND)
//
// Buzzer  : sounds the whole time the SOS button is held.
//           Also beeps while any sensor is at DANGER (set BUZZER_ON_DANGER 0 to turn that off).
// LED     : on while anything is at WARNING or DANGER.
//
// Libraries: "DHT sensor library" (Adafruit) + Adafruit Unified Sensor,
//            "SparkFun MAX3010x Pulse and Proximity Sensor Library"
// ============================================================

#include <Wire.h>
#include <DHT.h>
#include <math.h>
#include "MAX30105.h"
#include "spo2_algorithm.h"

// ---------------- Pins ----------------
#define PIN_MQ7     34
#define PIN_MQ135   35
#define PIN_MQ4     32
#define PIN_DHT     15
#define PIN_SDA     21
#define PIN_SCL     22
#define PIN_BUZZER  25
#define PIN_LED     26
#define PIN_SOS     13

#define DHT_TYPE          DHT11
#define BUZZER_ON_DANGER  1      // 1 = beep when any reading is at DANGER, 0 = only on SOS button

// ---------------- Limits (EDIT THESE) ----------------
// Gas: raw ADC counts (0-4095). Set from your clean-air readings:
//   CO about 1115, CH4 about 1115, NH3 about 50.
const int CO_WARN  = 1300, CO_DANGER  = 1700;
const int NH3_WARN = 300,  NH3_DANGER = 750;
const int CH4_WARN = 1300, CH4_DANGER = 1700;

// SpO2 (%): LOW is bad
const int SPO2_WARN = 93, SPO2_DANGER = 89;

// Temperature (C): HIGH is bad
const float TEMP_WARN = 35, TEMP_DANGER = 40;

// Motion: acceleration deviation from 1 g
const float MOVE_ON_G = 0.06, MOVE_OFF_G = 0.03;

const unsigned long GAS_WARMUP_MS = 60000UL;   // gas ignored for the first 60 s after power-on
const unsigned long PRINT_MS      = 3000;      // readable report interval
const unsigned long TELEMETRY_MS  = 1000;
const unsigned long SOS_REPORT_MS = 5000;      // keep a short press visible in telemetry
const char *DEVICE_ID             = "helmet-01";

// ---------------- State ----------------
DHT dht(PIN_DHT, DHT_TYPE);
MAX30105 particleSensor;
bool maxOk = false, mpuOk = false;
const uint8_t MPU_ADDR = 0x68;

int   rawCo = 0, rawNh3 = 0, rawCh4 = 0;
bool gasReadingsReady = false;
float tempC = NAN, humP = NAN;
bool tempSampleValid = false, humiditySampleValid = false;
bool  moving = false;
float motionEma = 0;

// MAX30102 SpO2
#define BUF_LEN 100
uint32_t irBuf[BUF_LEN], redBuf[BUF_LEN];
int ringIdx = 0, ringCount = 0, newSamples = 0;
int32_t spo2Val = 0, hrAlgo = 0;
int8_t spo2Valid = 0, hrValid = 0;
bool finger = false;

// levels: 0 = OK, 1 = WARNING, 2 = DANGER
int lvCo = 0, lvNh3 = 0, lvCh4 = 0, lvSpo2 = 0, lvTemp = 0, overall = 0;
const char *LV[] = { "OK", "WARNING", "DANGER" };

// ---------------- Helpers ----------------
int readAvg(int pin) {
  long sum = 0;
  for (int i = 0; i < 16; i++) sum += analogRead(pin);
  return sum / 16;
}

int levelHigh(float v, float warn, float danger) {   // bigger = worse
  if (v >= danger) return 2;
  if (v >= warn)   return 1;
  return 0;
}
int levelLow(float v, float warn, float danger) {    // smaller = worse
  if (v <= danger) return 2;
  if (v <= warn)   return 1;
  return 0;
}

// ---------------- MPU6050 ----------------
bool mpuInit() {
  Wire.beginTransmission(MPU_ADDR);
  if (Wire.endTransmission() != 0) return false;
  Wire.beginTransmission(MPU_ADDR); Wire.write(0x6B); Wire.write(0x00); Wire.endTransmission(true);
  return true;
}

void mpuUpdate() {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x3B);
  if (Wire.endTransmission(false) != 0) return;
  if (Wire.requestFrom((int)MPU_ADDR, 6, (int)true) != 6) return;
  int16_t ax = (Wire.read() << 8) | Wire.read();
  int16_t ay = (Wire.read() << 8) | Wire.read();
  int16_t az = (Wire.read() << 8) | Wire.read();
  float gx = ax / 16384.0f, gy = ay / 16384.0f, gz = az / 16384.0f;
  float dyn = fabsf(sqrtf(gx * gx + gy * gy + gz * gz) - 1.0f);
  motionEma = 0.9f * motionEma + 0.1f * dyn;
  if (!moving && motionEma > MOVE_ON_G)  moving = true;
  if (moving  && motionEma < MOVE_OFF_G) moving = false;
}

// ---------------- MAX30102 (SpO2 only) ----------------
void maxService() {
  if (!maxOk) return;
  particleSensor.check();
  while (particleSensor.available()) {
    uint32_t red = particleSensor.getFIFORed();
    uint32_t ir  = particleSensor.getFIFOIR();
    particleSensor.nextSample();

    finger = (ir > 50000);
    if (!finger) { ringCount = 0; newSamples = 0; spo2Valid = 0; continue; }

    irBuf[ringIdx] = ir;
    redBuf[ringIdx] = red;
    ringIdx = (ringIdx + 1) % BUF_LEN;
    if (ringCount < BUF_LEN) ringCount++;
    newSamples++;

    if (ringCount == BUF_LEN && newSamples >= 25) {
      newSamples = 0;
      uint32_t irOrd[BUF_LEN], redOrd[BUF_LEN];
      for (int i = 0; i < BUF_LEN; i++) {
        int idx = (ringIdx + i) % BUF_LEN;
        irOrd[i] = irBuf[idx];
        redOrd[i] = redBuf[idx];
      }
      maxim_heart_rate_and_oxygen_saturation(irOrd, BUF_LEN, redOrd,
                                             &spo2Val, &spo2Valid, &hrAlgo, &hrValid);
    }
  }
}

bool spo2Ready() {
  return finger && spo2Valid && spo2Val >= 70 && spo2Val <= 100;
}

// ---------------- Read everything and decide the levels (every 500 ms) ----------------
void updateReadings() {
  if (millis() >= GAS_WARMUP_MS) gasReadingsReady = true;
  rawCo  = readAvg(PIN_MQ7);
  rawNh3 = readAvg(PIN_MQ135);
  rawCh4 = readAvg(PIN_MQ4);

  static unsigned long lastDht = 0;
  if (millis() - lastDht >= 2000) {
    lastDht = millis();
    float t = dht.readTemperature();
    float h = dht.readHumidity();
    tempSampleValid = isfinite(t);
    humiditySampleValid = isfinite(h) && h >= 0 && h <= 100;
    if (tempSampleValid) tempC = t;
    if (humiditySampleValid) humP = h;
  }

  lvCo  = gasReadingsReady ? levelHigh(rawCo,  CO_WARN,  CO_DANGER)  : 0;
  lvNh3 = gasReadingsReady ? levelHigh(rawNh3, NH3_WARN, NH3_DANGER) : 0;
  lvCh4 = gasReadingsReady ? levelHigh(rawCh4, CH4_WARN, CH4_DANGER) : 0;

  bool spo2Ok = spo2Ready();
  lvSpo2 = spo2Ok ? levelLow((float)spo2Val, SPO2_WARN, SPO2_DANGER) : 0;
  lvTemp = isnan(tempC) ? 0 : levelHigh(tempC, TEMP_WARN, TEMP_DANGER);

  overall = max(max(max(lvCo, lvNh3), max(lvCh4, lvSpo2)), lvTemp);
}

// ---------------- Print (every 3 s) ----------------
void printReport() {
  bool spo2Ok = spo2Ready();

  Serial.println("------------------------------------------------------------");
  if (!gasReadingsReady) {
    const unsigned long now = millis();
    const unsigned long remaining = now < GAS_WARMUP_MS ? GAS_WARMUP_MS - now : 0;
    Serial.printf("(gas sensors warming up: %lu s left, gas alerts off)\n",
                  remaining / 1000);
  }
  Serial.printf("CO   (MQ-7)   : %4d   warn %4d   danger %4d   -> %s\n",
                rawCo, CO_WARN, CO_DANGER, LV[lvCo]);
  Serial.printf("NH3  (MQ-135) : %4d   warn %4d   danger %4d   -> %s\n",
                rawNh3, NH3_WARN, NH3_DANGER, LV[lvNh3]);
  Serial.printf("CH4  (MQ-4)   : %4d   warn %4d   danger %4d   -> %s\n",
                rawCh4, CH4_WARN, CH4_DANGER, LV[lvCh4]);

  if (!maxOk)         Serial.println("SpO2 (MAX30102): sensor not found");
  else if (!finger)   Serial.printf("SpO2 (MAX30102): no finger   warn <=%d   danger <=%d\n", SPO2_WARN, SPO2_DANGER);
  else if (!spo2Ok)   Serial.printf("SpO2 (MAX30102): measuring...   warn <=%d   danger <=%d\n", SPO2_WARN, SPO2_DANGER);
  else                Serial.printf("SpO2 (MAX30102): %3ld %%   warn <=%d   danger <=%d   -> %s\n",
                                    (long)spo2Val, SPO2_WARN, SPO2_DANGER, LV[lvSpo2]);

  if (isnan(tempC)) Serial.println("Temp (DHT11)  : no reading yet");
  else Serial.printf("Temp (DHT11)  : %.1f C   warn >=%.0f   danger >=%.0f   -> %s   | humidity %.0f %%\n",
                     tempC, TEMP_WARN, TEMP_DANGER, LV[lvTemp], humP);

  if (!mpuOk) Serial.println("Motion (MPU)  : sensor not found");
  else Serial.printf("Motion (MPU)  : %s   (movement %.3f g, counts as moving above %.2f g)\n",
                     moving ? "MOVING" : "STILL", motionEma, MOVE_ON_G);

  Serial.printf("OVERALL: %s   | SOS button: %s\n", LV[overall],
                digitalRead(PIN_SOS) == LOW ? "PRESSED" : "no");
}

// ---------------- USB telemetry ----------------
const char *telemetryReason(bool sosAlert, bool warmedUp) {
  if (sosAlert) return "Manual SOS";
  const int alertLevel = overall;
  if (alertLevel > 0) {
    if (lvCo == alertLevel) return "CO limit reached";
    if (lvNh3 == alertLevel) return "NH3 limit reached";
    if (lvCh4 == alertLevel) return "CH4 limit reached";
    if (lvSpo2 == alertLevel) return "SpO2 limit reached";
    if (lvTemp == alertLevel) return "Temperature limit reached";
  }
  return warmedUp ? "" : "Gas sensors warming up";
}

void printTelemetry(unsigned long now, bool sosAlert, bool buttonPressed) {
  const bool warmedUp = gasReadingsReady;
  const bool spo2Ok = spo2Ready();
  const bool thresholdDanger = overall == 2;
  const char *level = (sosAlert || thresholdDanger) ? "DANGER"
                    : (overall == 1 || !warmedUp) ? "WARNING" : "SAFE";

  Serial.printf("{\"device_id\":\"%s\",\"uptime_ms\":%lu,", DEVICE_ID, now);
  if (warmedUp) {
    Serial.printf("\"gas\":{\"co\":%d,\"nh3\":%d,\"ch4\":%d},", rawCo, rawNh3, rawCh4);
  } else {
    Serial.print("\"gas\":{\"co\":null,\"nh3\":null,\"ch4\":null},");
  }
  Serial.printf("\"gas_limits\":{\"co\":{\"warn\":%d,\"danger\":%d},"
                "\"nh3\":{\"warn\":%d,\"danger\":%d},\"ch4\":{\"warn\":%d,\"danger\":%d}},",
                CO_WARN, CO_DANGER, NH3_WARN, NH3_DANGER, CH4_WARN, CH4_DANGER);
  Serial.print("\"vitals\":{\"hr_valid\":false,\"spo2\":");
  if (spo2Ok) Serial.print((long)spo2Val);
  else Serial.print("null");
  Serial.printf(",\"spo2_valid\":%s,\"finger\":%s},\"env\":{\"temp\":",
                spo2Ok ? "true" : "false", finger ? "true" : "false");
  if (tempSampleValid) Serial.print(tempC, 1);
  else Serial.print("null");
  Serial.print(",\"humidity\":");
  if (humiditySampleValid) Serial.print(humP, 1);
  else Serial.print("null");
  Serial.printf("},\"level_name\":\"%s\",\"reason\":\"%s\",\"sos\":%s,"
                "\"buzzer_pressed\":%s,\"threshold_danger\":%s}\n",
                level, telemetryReason(sosAlert, warmedUp), sosAlert ? "true" : "false",
                buttonPressed ? "true" : "false", thresholdDanger ? "true" : "false");
}

// ---------------- Arduino ----------------
void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println("\n=== MineGuard USB monitor ===");

  pinMode(PIN_BUZZER, OUTPUT);
  pinMode(PIN_LED, OUTPUT);
  pinMode(PIN_SOS, INPUT_PULLUP);
  analogReadResolution(12);
  dht.begin();

  Wire.begin(PIN_SDA, PIN_SCL);
  Wire.setClock(400000);

  mpuOk = mpuInit();
  Serial.println(mpuOk ? "MPU6050 found" : "MPU6050 NOT found");

  maxOk = particleSensor.begin(Wire, I2C_SPEED_FAST);
  if (maxOk) {
    particleSensor.setup(60, 4, 2, 100, 411, 4096);
    Serial.println("MAX30102 found (rest a fingertip lightly on it for SpO2)");
  } else {
    Serial.println("MAX30102 NOT found");
  }
}

void loop() {
  unsigned long now = millis();
  static unsigned long lastMpu = 0, lastRead = 0, lastPrint = 0;

  maxService();                                   // keep the MAX30102 buffer drained

  if (mpuOk && now - lastMpu >= 100)  { lastMpu = now;  mpuUpdate(); }
  if (now - lastRead  >= 500)         { lastRead = now; updateReadings(); }
  if (now - lastPrint >= PRINT_MS)    { lastPrint = now; printReport(); }

  // LED: on while anything is at WARNING or DANGER
  digitalWrite(PIN_LED, overall >= 1 ? HIGH : LOW);

  // Buzzer: SOS button held = steady ON. Otherwise beep at DANGER (optional).
  bool sos = (digitalRead(PIN_SOS) == LOW);
  if (sos) {
    digitalWrite(PIN_BUZZER, HIGH);
  } else if (BUZZER_ON_DANGER && overall == 2) {
    digitalWrite(PIN_BUZZER, (now % 600) < 300 ? HIGH : LOW);
  } else {
    digitalWrite(PIN_BUZZER, LOW);
  }

  static unsigned long lastTelemetry = 0, sosSeenAt = 0;
  static bool sosAlert = false, previousSosAlert = false, previousDanger = false;
  if (sos) {
    sosAlert = true;
    sosSeenAt = now;
  } else if (sosAlert && now - sosSeenAt >= SOS_REPORT_MS) {
    sosAlert = false;
  }

  const bool thresholdDanger = overall == 2;
  if (now - lastTelemetry >= TELEMETRY_MS || sosAlert != previousSosAlert || thresholdDanger != previousDanger) {
    printTelemetry(now, sosAlert, sos);
    lastTelemetry = now;
    previousSosAlert = sosAlert;
    previousDanger = thresholdDanger;
  }

  delay(2);
}
