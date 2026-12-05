// 프로즌체인 온도센서 — ESP32 + DS18B20(방수 프로브)
// USB로 PC에 꽂으면 2초마다 "T:-19.38" 한 줄을 보낸다.
// PC 쪽 sensor/bridge.py 가 이 줄을 읽어 서버(/api/readings)에 올린다. (와이파이 설정 불필요)
//
// 배선 (DS18B20 3선)
//   빨강 VDD  → ESP32 3V3
//   검정 GND  → ESP32 GND
//   노랑 DATA → ESP32 GPIO4  (+ DATA와 3V3 사이 4.7kΩ 저항. 모듈형이면 저항 내장)
//
// Arduino IDE: 보드 "ESP32 Dev Module", 라이브러리 "OneWire", "DallasTemperature" 설치

#include <OneWire.h>
#include <DallasTemperature.h>

const int ONE_WIRE_PIN = 4;
OneWire oneWire(ONE_WIRE_PIN);
DallasTemperature sensors(&oneWire);

void setup() {
  Serial.begin(115200);
  sensors.begin();
  sensors.setResolution(12);  // 0.0625℃ 단위
}

void loop() {
  sensors.requestTemperatures();
  float t = sensors.getTempCByIndex(0);
  if (t == DEVICE_DISCONNECTED_C) {
    Serial.println("ERR:sensor");
  } else {
    Serial.print("T:");
    Serial.println(t, 2);
  }
  delay(2000);
}
