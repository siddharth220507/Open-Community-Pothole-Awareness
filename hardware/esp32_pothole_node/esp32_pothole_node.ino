/*
 * CivicWatch Pothole Telemetry Node — ESP32 + NEO-6M GPS (+ optional MPU6050)
 *
 * Transport:
 *  1) Every 1000 ms: HTTP POST -> http://<LAPTOP_IP>:5000/api/reports/hardware-telemetry
 *     Header: x-api-key: civicwatch-yolo-2026
 *     Body:   { gps_fix, sats, lat, lng, speed_kmh, z_shock, ax_g, ay_g, az_g, jolt_g,
 *               bump, mpu_severity, source: "esp32_wifi" }
 *  2) Backup local HTTP server: GET http://<ESP32_IP>/telemetry
 *  3) USB Serial (115200 baud), read by webcam-detector/hardware_bridge.py:
 *     - ~50 Hz MPU6050 sample:
 *       { "type":"imu","ms":<uptime>,"ax":..,"ay":..,"az":.. (g),
 *         "jolt_g":.. (|az - calibrated baseline|),"gps_fix":..,"sats":..,
 *         "lat":..,"lng":..,"speed_kmh":.. }
 *     - 1 Hz GPS heartbeat when no MPU sample went out in the last second, so the
 *       node still reads Online with the accelerometer unplugged.
 *
 *  Wi-Fi is optional: keep WIFI_SSID as the placeholder to run USB-serial only.
 *  Acceleration is reported in g (+/-4g, 8192 LSB/g) after a startup Z baseline
 *  calibration, so a tilted mount does not read as a permanent pothole.
 *
 * Wiring:
 *  - NEO-6M TX -> ESP32 GPIO 16 (RX2)
 *  - NEO-6M RX -> ESP32 GPIO 17 (TX2)
 *  - NEO-6M VCC -> 3.3V or 5V (check module regulator), GND -> GND
 *  - Optional MPU6050 SDA -> GPIO 21, SCL -> GPIO 22, VCC -> 3.3V, GND -> GND
 *
 * Required Library (Arduino Library Manager):
 *  - TinyGPSPlus by Mikal Hart
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <WebServer.h>
#include <TinyGPSPlus.h>
#include <Wire.h>
#include <math.h>

// ===================== USER CONFIGURATION =====================
const char* WIFI_SSID     = "Siddharth Personal";
const char* WIFI_PASSWORD = 12345678;
const char* LAPTOP_IP     = "10.14.28.22"; // Laptop Wi-Fi IPv4 (check with `ipconfig`)
const uint16_t SERVER_PORT = 5000;
const char* API_KEY       = "civicwatch-yolo-2026";
// ==============================================================

// NEO-6M UART2 pins
static const int GPS_RX_PIN = 16;
static const int GPS_TX_PIN = 17;
static const uint32_t GPS_BAUD = 9600;

// Optional MPU6050 I2C pins & address
static const int MPU_SDA_PIN = 21;
static const int MPU_SCL_PIN = 22;
static const uint8_t MPU_ADDR = 0x68;

// Timing intervals (ms)
static const unsigned long POST_INTERVAL_MS      = 1000;
static const unsigned long MPU_SAMPLE_INTERVAL_MS = 20;
static const unsigned long WIFI_RETRY_INTERVAL_MS = 10000;
// Startup Z-axis baseline calibration (average of the node at rest).
static const int BASELINE_SAMPLES = 60;
static const int BASELINE_INTERVAL_MS = 10;
// GPS-only heartbeat cadence when the accelerometer is silent.
static const unsigned long SERIAL_HEARTBEAT_MS = 1000;

HardwareSerial GPSSerial(2);
TinyGPSPlus gps;
WebServer server(80);

bool mpuAvailable = false;
// Resting Z acceleration measured at boot (~1.0 g on a level mount).
float zBaselineG = 1.0f;
unsigned long lastSerialMs = 0;
float peakZShock = 0.0f;
float lastReportedZShock = 0.0f;
// Latest 3-axis reading, in g (1.0 g = level at rest).
float lastAccelXg = 0.0f;
float lastAccelYg = 0.0f;
float lastAccelZg = 1.0f;
// Strongest vertical jolt since the last HTTP post, so 1 Hz uploads still carry the spike.
float peakJoltSincePost = 0.0f;
bool lastReportedBump = false;
String lastReportedSeverity = "None";

unsigned long lastPostMs = 0;
unsigned long lastMpuSampleMs = 0;
unsigned long lastWifiRetryMs = 0;

void drainGps() {
  while (GPSSerial.available() > 0) {
    gps.encode(GPSSerial.read());
  }
}

bool initMpu6050() {
  Wire.begin(MPU_SDA_PIN, MPU_SCL_PIN);
  Wire.beginTransmission(MPU_ADDR);
  if (Wire.endTransmission() != 0) {
    return false;
  }

  // Wake up MPU6050 (PWR_MGMT_1 = 0x6B -> 0x00)
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x6B);
  Wire.write(0x00);
  if (Wire.endTransmission() != 0) {
    return false;
  }

  // Configure +/- 4g full scale range (ACCEL_CONFIG = 0x1C -> 0x08, 8192 LSB/g)
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x1C);
  Wire.write(0x08);
  Wire.endTransmission();

  return true;
}

// Vertical jolt in g: deviation of measured Z acceleration from the calibrated
// resting baseline, so mounting tilt is not reported as a permanent shock.
float joltFromAzG(float azG) {
  return fabsf(azG - zBaselineG);
}

// Averages the Z axis at rest so jolt_g = |az - baseline|.
void calibrateBaseline() {
  if (!mpuAvailable) return;

  float sum = 0.0f;
  int taken = 0;
  for (int i = 0; i < BASELINE_SAMPLES; i++) {
    drainGps();
    float axG = 0.0f, ayG = 0.0f, azG = 1.0f;
    if (readMpuAccel(axG, ayG, azG)) {
      sum += azG;
      taken++;
    }
    delay(BASELINE_INTERVAL_MS);
  }

  if (taken > 0) {
    float measured = sum / (float)taken;
    // Reject a bogus reading (node moving / wiring fault) and fall back to 1 g.
    zBaselineG = (measured > 0.5f && measured < 1.5f) ? measured : 1.0f;
  }
  Serial.printf("[MPU6050] Z baseline %.3f g from %d samples; jolt = |az - baseline|\n", zBaselineG, taken);
}

// Reads ACCEL_XOUT_H..ACCEL_ZOUT_L (0x3B..0x40) -> ax/ay/az in g at +/- 4g (8192 LSB/g).
bool readMpuAccel(float& axG, float& ayG, float& azG) {
  if (!mpuAvailable) return false;

  Wire.beginTransmission(MPU_ADDR);
  Wire.write(0x3B);
  if (Wire.endTransmission(false) != 0) return false;

  uint8_t count = Wire.requestFrom((uint16_t)MPU_ADDR, (uint8_t)6, true);
  if (count < 6) return false;

  int16_t rawX = (int16_t)((Wire.read() << 8) | Wire.read());
  int16_t rawY = (int16_t)((Wire.read() << 8) | Wire.read());
  int16_t rawZ = (int16_t)((Wire.read() << 8) | Wire.read());

  axG = (float)rawX / 8192.0f;
  ayG = (float)rawY / 8192.0f;
  azG = (float)rawZ / 8192.0f;
  return true;
}

// One JSON line per sample on USB Serial, consumed by webcam-detector/hardware_bridge.py.
void streamImuSerial(float axG, float ayG, float azG) {
  bool gpsFix = gps.location.isValid() && (gps.location.age() < 3000);
  double lat = gpsFix ? gps.location.lat() : 0.0;
  double lng = gpsFix ? gps.location.lng() : 0.0;
  double speedKmh = (gpsFix && gps.speed.isValid()) ? gps.speed.kmph() : 0.0;

  int sats = gps.satellites.isValid() ? (int)gps.satellites.value() : 0;

  char buf[320];
  snprintf(
    buf,
    sizeof(buf),
    "{\"type\":\"imu\",\"ms\":%lu,\"ax\":%.3f,\"ay\":%.3f,\"az\":%.3f,\"jolt_g\":%.3f,"
    "\"gps_fix\":%s,\"sats\":%d,\"lat\":%.6f,\"lng\":%.6f,\"speed_kmh\":%.2f}",
    (unsigned long)millis(),
    axG,
    ayG,
    azG,
    joltFromAzG(azG),
    gpsFix ? "true" : "false",
    sats,
    lat,
    lng,
    speedKmh
  );
  Serial.println(buf);
  lastSerialMs = millis();
}

// 1 Hz GPS heartbeat: keeps the Python bridge (and NODE STATUS) live even when
// the MPU6050 is missing, so the bus is still tracked with 0 sats indoors.
void streamGpsSerial() {
  bool gpsFix = gps.location.isValid() && (gps.location.age() < 3000);
  int sats = gps.satellites.isValid() ? (int)gps.satellites.value() : 0;
  double lat = gpsFix ? gps.location.lat() : 0.0;
  double lng = gpsFix ? gps.location.lng() : 0.0;
  double speedKmh = (gpsFix && gps.speed.isValid()) ? gps.speed.kmph() : 0.0;

  char buf[220];
  snprintf(
    buf,
    sizeof(buf),
    "{\"type\":\"gps\",\"ms\":%lu,\"gps_fix\":%s,\"sats\":%d,\"lat\":%.6f,\"lng\":%.6f,\"speed_kmh\":%.2f}",
    (unsigned long)millis(),
    gpsFix ? "true" : "false",
    sats,
    lat,
    lng,
    speedKmh
  );
  Serial.println(buf);
  lastSerialMs = millis();
}

void classifyShock(float zShock, bool& bump, String& severity) {
  if (!mpuAvailable) {
    bump = false;
    severity = "None";
    return;
  }
  if (zShock >= 10.0f) {
    bump = true;
    severity = "High";
  } else if (zShock >= 5.5f) {
    bump = true;
    severity = "Medium";
  } else if (zShock >= 2.5f) {
    bump = true;
    severity = "Low";
  } else {
    bump = false;
    severity = "None";
  }
}

String buildTelemetryJson(float zShock, bool bump, const String& severity) {
  bool gpsFix = gps.location.isValid() && (gps.location.age() < 3000);
  int sats = gps.satellites.isValid() ? (int)gps.satellites.value() : 0;
  double lat = gpsFix ? gps.location.lat() : 0.0;
  double lng = gpsFix ? gps.location.lng() : 0.0;
  double speedKmh = (gpsFix && gps.speed.isValid()) ? gps.speed.kmph() : 0.0;

  char buf[460];
  snprintf(
    buf,
    sizeof(buf),
    "{\"gps_fix\":%s,\"sats\":%d,\"lat\":%.6f,\"lng\":%.6f,\"speed_kmh\":%.2f,"
    "\"z_shock\":%.2f,\"ax_g\":%.3f,\"ay_g\":%.3f,\"az_g\":%.3f,\"jolt_g\":%.3f,"
    "\"bump\":%s,\"mpu_severity\":\"%s\",\"source\":\"esp32_wifi\"}",
    gpsFix ? "true" : "false",
    sats,
    lat,
    lng,
    speedKmh,
    zShock,
    lastAccelXg,
    lastAccelYg,
    lastAccelZg,
    peakJoltSincePost,
    bump ? "true" : "false",
    severity.c_str()
  );
  return String(buf);
}

void handleGetTelemetry() {
  drainGps();
  float zVal = mpuAvailable ? max(peakZShock, lastReportedZShock) : 0.0f;
  bool bump = false;
  String sev = "None";
  classifyShock(zVal, bump, sev);

  String json = buildTelemetryJson(zVal, bump, sev);
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.send(200, "application/json", json);
}

void handleRoot() {
  String msg = "{\"service\":\"CivicWatch ESP32 Telemetry Node\",\"endpoint\":\"/telemetry\",\"ip\":\"" +
               WiFi.localIP().toString() + "\"}";
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.send(200, "application/json", msg);
}

// Wi-Fi telemetry only runs when a real SSID/password was configured.
bool wifiConfigured() {
  if (WIFI_SSID == nullptr || WIFI_SSID[0] == '\0') return false;
  return String(WIFI_SSID).indexOf("YOUR_WIFI") < 0;
}

void connectWifi() {
  if (!wifiConfigured()) {
    Serial.println("[WiFi] Not configured; running USB-serial telemetry only.");
    return;
  }

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.printf("[WiFi] Connecting to %s", WIFI_SSID);

  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 15000) {
    delay(250);
    drainGps();
    Serial.print(".");
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("[WiFi] Connected! ESP32 IP: ");
    Serial.println(WiFi.localIP());
    Serial.printf("[HTTP] Backup endpoint: http://%s/telemetry\n", WiFi.localIP().toString().c_str());
  } else {
    Serial.println("[WiFi] Connection pending; will retry in background.");
  }
}

void postTelemetryToBackend(const String& payload) {
  if (WiFi.status() != WL_CONNECTED) return;

  HTTPClient http;
  String url = String("http://") + LAPTOP_IP + ":" + String(SERVER_PORT) + "/api/reports/hardware-telemetry";
  http.setTimeout(1500);
  if (!http.begin(url)) {
    Serial.println("[POST] Failed to initialize HTTPClient.");
    return;
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-api-key", API_KEY);

  int httpCode = http.POST(payload);
  if (httpCode > 0) {
    Serial.printf("[POST %d] %s\n", httpCode, payload.c_str());
  } else {
    Serial.printf("[POST ERR %s] %s\n", http.errorToString(httpCode).c_str(), payload.c_str());
  }
  http.end();
}

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println("\n=== CivicWatch ESP32 Wi-Fi Telemetry Node ===");

  GPSSerial.begin(GPS_BAUD, SERIAL_8N1, GPS_RX_PIN, GPS_TX_PIN);
  Serial.printf("[GPS] NEO-6M UART2 started on RX=%d TX=%d @ %lu baud\n", GPS_RX_PIN, GPS_TX_PIN, GPS_BAUD);

  mpuAvailable = initMpu6050();
  Serial.printf("[MPU6050] %s\n", mpuAvailable ? "Detected on I2C 0x68 (+/-4g)" : "Not detected (running GPS-only)");

  calibrateBaseline();
  connectWifi();

  server.on("/", HTTP_GET, handleRoot);
  server.on("/telemetry", HTTP_GET, handleGetTelemetry);
  server.begin();
  Serial.println("[HTTP] Local telemetry server started on port 80 (/telemetry)");
}

void loop() {
  drainGps();
  server.handleClient();

  unsigned long now = millis();

  // Sample the optional MPU6050 at ~50 Hz to catch transient pothole shocks,
  // and stream each 3-axis sample over USB Serial for the Python bridge.
  if (mpuAvailable && (now - lastMpuSampleMs >= MPU_SAMPLE_INTERVAL_MS)) {
    lastMpuSampleMs = now;
    float axG = 0.0f, ayG = 0.0f, azG = 1.0f;
    if (readMpuAccel(axG, ayG, azG)) {
      lastAccelXg = axG;
      lastAccelYg = ayG;
      lastAccelZg = azG;
      float joltG = joltFromAzG(azG);
      float shockMs2 = joltG * 9.81f;
      if (joltG > peakJoltSincePost) {
        peakJoltSincePost = joltG;
      }
      if (shockMs2 > peakZShock) {
        peakZShock = shockMs2;
      }
      streamImuSerial(axG, ayG, azG);
    }
  }

  // GPS heartbeat when the accelerometer sent nothing this second (absent MPU).
  if (now - lastSerialMs >= SERIAL_HEARTBEAT_MS) {
    streamGpsSerial();
  }

  // Auto-reconnect Wi-Fi if dropped
  if (wifiConfigured() && WiFi.status() != WL_CONNECTED && (now - lastWifiRetryMs >= WIFI_RETRY_INTERVAL_MS)) {
    lastWifiRetryMs = now;
    Serial.println("[WiFi] Reconnecting...");
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  }

  // Send telemetry every 1000 ms
  if (now - lastPostMs >= POST_INTERVAL_MS) {
    lastPostMs = now;

    float zShockToSend = mpuAvailable ? peakZShock : 0.0f;
    bool bump = false;
    String severity = "None";
    classifyShock(zShockToSend, bump, severity);

    lastReportedZShock = zShockToSend;
    lastReportedBump = bump;
    lastReportedSeverity = severity;
    peakZShock = 0.0f;

    String payload = buildTelemetryJson(zShockToSend, bump, severity);
    peakJoltSincePost = 0.0f;
    postTelemetryToBackend(payload);
    drainGps();
  }
}