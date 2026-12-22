import io
import time
from queue import Queue
from threading import Event
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

pytest.importorskip("serial")

from src.backend import main, usb_bridge
from src.backend.helmet import HelmetReading


TELEMETRY = HelmetReading(
    device_id="usb-test",
    gas={"co": 2876, "ch4": 101, "nh3": None},
    gas_limits={"co": {"warn": 1300, "danger": 1700},
                "ch4": {"warn": 1300, "danger": 1700},
                "nh3": {"warn": 300, "danger": 750}},
    vitals={"bpm": None, "spo2": 96, "hr_valid": False, "spo2_valid": True},
    env={"temp": 25.6, "humidity": 48},
    level_name="DANGER",
    reason="CO sensor warning",
    sos=True,
    buzzer_pressed=True,
    threshold_danger=True,
    fusion_danger=True,
    strapped=False,
)


def test_serial_only_accepts_complete_valid_readings(monkeypatch):
    frame = TELEMETRY.model_dump_json().encode()
    monkeypatch.setattr(usb_bridge, "MAX_PACKET_BYTES", 1024)
    chunks = iter([
        b"Boot log\r\n",
        b'{"device_id":"incomplete"}\n',
        b"x" * 1024,
        frame.replace(b"usb-test", b"must-be-discarded") + b"\n",
        frame[:30],
        b"",
        frame[30:] + b"\r\n",
    ])
    port = SimpleNamespace(read_until=lambda *_: next(chunks))
    assert next(usb_bridge.read_packets(port)) == TELEMETRY


def test_usb_discovery_can_match_a_board_across_port_changes(monkeypatch):
    ports = [
        SimpleNamespace(device="/dev/new", vid=0x303A, pid=0x1001, serial_number="helmet"),
        SimpleNamespace(device="/dev/another", vid=0x303A, pid=0x1001, serial_number="other"),
        SimpleNamespace(device="/dev/unrelated", vid=None, pid=None, serial_number=None),
    ]
    monkeypatch.setattr(usb_bridge.list_ports, "comports", lambda: ports)
    assert usb_bridge.find_ports(usb_bridge.usb_id("303a:1001"), "helmet") == ["/dev/new"]
    assert usb_bridge.find_ports((0x303A, 0x1001), None) == ["/dev/new", "/dev/another"]


def test_forwarded_serial_reading_uses_existing_ingest(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "DB_PATH", tmp_path / "mineguard.db")
    monkeypatch.setenv("MINEGUARD_HELMET_API_KEY", "local-test-key")
    pending = Queue()
    pending.put((time.monotonic(), TELEMETRY))
    stop = Event()

    with TestClient(main.app) as client:
        def upload(request, timeout):
            response = client.post("/api/readings", content=request.data, headers=dict(request.header_items()))
            assert response.status_code == 200
            stop.set()
            return io.BytesIO(response.content)

        monkeypatch.setattr(usb_bridge, "build_opener", lambda *_: SimpleNamespace(open=upload))
        usb_bridge.forward_latest("https://mineguard.example/api/readings", "local-test-key", pending, stop)
        received = client.get("/api/latest", params={"device_id": "usb-test"}).json()
        assert HelmetReading.model_validate(received) == TELEMETRY


@pytest.mark.parametrize("origin", ["http://mineguard.example", "https://key@mineguard.example", "https://mineguard.example/api/readings"])
def test_bridge_rejects_unsafe_or_incorrect_ingest_origin(origin):
    with pytest.raises(ValueError):
        usb_bridge.api_endpoint(origin)
