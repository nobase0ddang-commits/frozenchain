"""센서 브리지: ESP32(USB 시리얼)의 "T:-19.38" 줄을 읽어 프로즌체인 서버에 올린다.

사용법 (Windows PowerShell):
    py -3 -m pip install pyserial requests
    py -3 sensor/bridge.py --port COM3 --cargo <화물 주소>

옵션
    --port      ESP32가 잡힌 COM 포트 (장치 관리자 > 포트에서 확인)
    --cargo     대시보드에 보이는 화물 계정 주소(전체)
    --api       서버 주소 (기본 http://localhost:8787)
    --every     체인에 올리는 간격(초, 기본 3). 센서는 2초마다 재지만 거래 수를 줄이려고 묶는다
    --fake      센서 없이 시험: 키보드로 온도를 입력
"""
import argparse
import sys
import time

import requests


def post(api, cargo, temp):
    r = requests.post(f"{api}/api/readings", json={"cargo": cargo, "tempC": round(temp, 1), "sensorId": "esp32-ds18b20"}, timeout=30)
    j = r.json()
    if r.ok:
        print(f"  ↑ {temp:.1f}℃ 기록  tx {j['sig'][:10]}…")
    else:
        print(f"  ✗ 기록 실패: {j.get('error')}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port")
    ap.add_argument("--cargo", required=True)
    ap.add_argument("--api", default="http://localhost:8787")
    ap.add_argument("--every", type=float, default=3.0)
    ap.add_argument("--fake", action="store_true")
    a = ap.parse_args()

    if a.fake:
        print("시험 모드: 온도를 입력하고 Enter (끝내려면 Ctrl+C)")
        for line in sys.stdin:
            line = line.strip().lstrip("﻿")
            if not line:
                continue
            try:
                post(a.api, a.cargo, float(line))
            except ValueError:
                print("숫자를 입력하세요")
        return

    import serial  # pyserial

    ser = serial.Serial(a.port, 115200, timeout=5)
    print(f"{a.port} 연결됨 → {a.api} / 화물 {a.cargo[:6]}…")
    buf, last = [], 0.0
    while True:
        line = ser.readline().decode(errors="ignore").strip()
        if not line.startswith("T:"):
            if line:
                print("센서:", line)
            continue
        t = float(line[2:])
        buf.append(t)
        print(f"측정 {t:.2f}℃")
        if time.time() - last >= a.every:
            post(a.api, a.cargo, sum(buf) / len(buf))  # 구간 평균을 올림
            buf, last = [], time.time()


if __name__ == "__main__":
    main()
