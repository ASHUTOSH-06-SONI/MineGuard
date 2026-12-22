import pytest
from fastapi.testclient import TestClient

from src.backend import helmet, main


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "DB_PATH", tmp_path / "mineguard.db")
    monkeypatch.setenv("MINEGUARD_HELMET_API_KEY", "test-key")
    monkeypatch.delenv("API_KEY", raising=False)
    monkeypatch.delenv("MINEGUARD_ALLOW_UNAUTHENTICATED_READINGS", raising=False)
    with TestClient(main.app) as api:
        yield api


@pytest.fixture
def packet():
    return {
        "device_id": "helmet-01",
        "gas": {"co": 3250, "nh3": 420, "ch4": 412},
        "vitals": {"bpm": 0, "spo2": None, "hr_valid": False, "spo2_valid": False, "finger": False},
        "env": {"temp": None, "humidity": 72},
        "level_name": "DANGER",
        "reason": "CO spike",
        "sos": True,
        "strapped": False,
        "uptime_ms": 92000,
    }


KEY = {"x-api-key": "test-key"}


def test_helmet_round_trip_preserves_legacy_worker_data(client, packet, monkeypatch):
    assert client.get("/api/latest").json() == {"empty": True}
    assert client.get("/api/helmet/history").json() == []
    legacy_paths = ["/api/workers", "/api/history", "/api/alerts/active", "/api/mine/topology", "/api/risk/1"]
    before = {path: client.get(path).json() for path in legacy_paths}

    monkeypatch.setattr(helmet, "reading_timestamp", lambda: 10000)
    untrusted_metadata = {"received_at": 999999, "age_ms": 0, "reading_id": 999999}
    assert client.post("/api/readings", json={**packet, **untrusted_metadata}, headers=KEY).json() == {"ok": True}

    monkeypatch.setattr(helmet, "reading_timestamp", lambda: 23000)
    response = client.get("/api/latest")
    stored = {
        **packet,
        "gas_limits": None,
        "buzzer_pressed": None,
        "threshold_danger": None,
        "fusion_danger": None,
        "received_at": 10000,
        "reading_id": 1,
    }
    assert response.json() == {**stored, "age_ms": 13000}
    assert response.headers["cache-control"] == "no-store"
    assert client.get("/api/helmet/history").json() == [stored]
    assert all(client.get(path).json() == before[path] for path in legacy_paths)

    # When the server clock goes backwards the packet is not reported as fresh.
    monkeypatch.setattr(helmet, "reading_timestamp", lambda: 9900)
    assert client.get("/api/latest").json()["age_ms"] is None


@pytest.mark.parametrize("flag", ["sos", "buzzer_pressed", "threshold_danger", "fusion_danger"])
def test_danger_flags_survive_ingest_and_history(client, packet, flag):
    reading = {**packet, "level_name": "SAFE", "sos": False, flag: True}
    assert client.post("/api/readings", json=reading, headers=KEY).status_code == 200
    assert client.get("/api/latest").json()[flag] is True
    assert client.get("/api/helmet/history").json()[0][flag] is True


def test_firmware_gas_limits_survive_ingest_and_must_be_ordered(client, packet):
    limits = {
        "co": {"warn": 1300, "danger": 1700},
        "ch4": {"warn": 1300, "danger": 1700},
        "nh3": {"warn": 300, "danger": 750},
    }
    assert client.post("/api/readings", json={**packet, "gas_limits": limits}, headers=KEY).status_code == 200
    assert client.get("/api/latest").json()["gas_limits"] == limits
    bad_limits = {**limits, "nh3": {"warn": 750, "danger": 300}}
    assert client.post("/api/readings", json={**packet, "gas_limits": bad_limits}, headers=KEY).status_code == 422
    assert client.get("/api/helmet/history").json()[0]["gas_limits"] == limits


def test_ingest_requires_configured_key_or_explicit_private_mode(client, packet, monkeypatch):
    assert client.post("/api/readings", json=packet).status_code == 401
    assert client.post("/api/readings", json=packet, headers={"x-api-key": "wrong"}).status_code == 401
    monkeypatch.delenv("MINEGUARD_HELMET_API_KEY")
    assert client.post("/api/readings", json=packet).status_code == 503
    assert client.get("/api/latest").json() == {"empty": True}

    monkeypatch.setenv("MINEGUARD_ALLOW_UNAUTHENTICATED_READINGS", "1")
    assert client.post("/api/readings", json=packet).status_code == 200
    monkeypatch.setenv("API_KEY", "test-key")
    assert client.post("/api/readings", json=packet).status_code == 401
    assert client.post("/api/readings", json=packet, headers=KEY).status_code == 200


@pytest.mark.parametrize(
    "invalid",
    [
        {"level_name": "UNKNOWN"},
        {"gas": {"co": 4096, "nh3": 100, "ch4": 2}},
        {"gas": {"co": "819", "nh3": 100, "ch4": 2}},
        {"vitals": {"bpm": 0, "hr_valid": True, "spo2_valid": False}},
        {"env": {"temp": None, "humidity": 101}},
        {"strapped": "false"},
    ],
)
def test_bad_packet_does_not_replace_latest(client, packet, invalid):
    assert client.post("/api/readings", json=packet, headers=KEY).status_code == 200
    assert client.post("/api/readings", json={**packet, **invalid}, headers=KEY).status_code == 422
    latest = client.get("/api/latest").json()
    assert latest["reading_id"] == 1
    assert latest["level_name"] == "DANGER"


def test_ingest_rejects_oversized_and_truncated_json(client):
    assert client.post("/api/readings", content=b" " * (100 * 1024 + 1), headers=KEY).status_code == 413
    assert client.post("/api/readings", content=b'{"gas":', headers=KEY).status_code == 422
    assert client.get("/api/latest").json() == {"empty": True}


def test_history_is_bounded_and_filterable(client, packet):
    for index in range(502):
        device = f"helmet-{index % 2}"
        assert client.post("/api/readings", json={**packet, "device_id": device}, headers=KEY).status_code == 200
    history = client.get("/api/helmet/history").json()
    assert [reading["reading_id"] for reading in history] == list(range(3, 503))
    assert client.get("/api/latest", params={"device_id": "helmet-0"}).json()["reading_id"] == 501
    assert client.get("/api/latest", params={"device_id": "missing"}).json() == {"empty": True}
    selected = client.get("/api/helmet/history", params={"device_id": "helmet-0", "limit": 2}).json()
    assert [reading["reading_id"] for reading in selected] == [499, 501]


def test_dashboard_assets_and_existing_websocket_are_served(client):
    dashboard = client.get("/")
    assert dashboard.status_code == 200
    assert '/assets/app.js' in dashboard.text
    assert 'id="demo-controls"' in dashboard.text
    for name in ("styles.css", "app.js", "live.js"):
        assert client.get(f"/assets/{name}").status_code == 200
    with client.websocket_connect("/ws/dashboard") as socket:
        assert socket.receive_json()["type"] == "telemetry"
