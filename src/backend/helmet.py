from __future__ import annotations

import json
import os
import secrets
import sqlite3
import time
from collections.abc import Callable
from contextlib import closing
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from starlette.concurrency import run_in_threadpool


HISTORY_SIZE = 500
MAX_PACKET_BYTES = 100 * 1024
DeviceId = Annotated[str, Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_.:-]+$")]
RawAdc = Annotated[int, Field(ge=0, le=4095)]


class PacketModel(BaseModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False)


class Gas(PacketModel):
    co: RawAdc | None
    nh3: RawAdc | None
    ch4: RawAdc | None


class GasLimit(PacketModel):
    warn: RawAdc
    danger: RawAdc

    @model_validator(mode="after")
    def check_order(self) -> GasLimit:
        if self.warn >= self.danger:
            raise ValueError("gas warning limit must be below the danger limit")
        return self


class GasLimits(PacketModel):
    co: GasLimit
    nh3: GasLimit
    ch4: GasLimit


class Vitals(PacketModel):
    bpm: Annotated[float, Field(ge=0)] | None = None
    spo2: Annotated[float, Field(ge=0, le=100)] | None = None
    hr_valid: bool
    spo2_valid: bool
    finger: bool | None = None

    @model_validator(mode="after")
    def check_valid_readings(self) -> Vitals:
        if self.hr_valid and not self.bpm:
            raise ValueError("hr_valid requires a positive bpm")
        if self.spo2_valid and not self.spo2:
            raise ValueError("spo2_valid requires a positive spo2")
        return self


class Environment(PacketModel):
    temp: float | None
    humidity: Annotated[float, Field(ge=0, le=100)] | None


class HelmetReading(PacketModel):
    device_id: DeviceId
    gas: Gas
    gas_limits: GasLimits | None = None
    vitals: Vitals
    env: Environment
    level_name: Literal["SAFE", "WARNING", "DANGER", "CRITICAL"]
    reason: Annotated[str, Field(max_length=500)] | None = None
    sos: bool | None = None
    buzzer_pressed: bool | None = None
    threshold_danger: bool | None = None
    fusion_danger: bool | None = None
    strapped: bool | None = None
    uptime_ms: Annotated[int, Field(ge=0, le=2**53 - 1)] | None = None


def create_helmet_table(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS helmet_readings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            device_id TEXT NOT NULL,
            received_at INTEGER NOT NULL,
            packet TEXT NOT NULL
        )
        """
    )


def reading_timestamp() -> int:
    return time.time_ns() // 1_000_000


def as_packet(row: sqlite3.Row) -> dict:
    return {**json.loads(row["packet"]), "reading_id": row["id"], "received_at": row["received_at"]}


def create_helmet_router(connect: Callable[[], sqlite3.Connection]) -> APIRouter:
    router = APIRouter(tags=["Helmet telemetry"])

    def save_reading(reading: HelmetReading) -> None:
        # Firmware ADC values have different units from the worker risk models.
        with closing(connect()) as conn, conn:
            conn.execute(
                "INSERT INTO helmet_readings (device_id, received_at, packet) VALUES (?, ?, ?)",
                (reading.device_id, reading_timestamp(), reading.model_dump_json()),
            )
            conn.execute(
                """
                DELETE FROM helmet_readings
                WHERE id < (SELECT id FROM helmet_readings ORDER BY id DESC LIMIT 1 OFFSET ?)
                """,
                (HISTORY_SIZE - 1,),
            )

    def read_rows(device_id: str | None, limit: int) -> list[sqlite3.Row]:
        with closing(connect()) as conn:
            if device_id is None:
                return conn.execute("SELECT * FROM helmet_readings ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
            return conn.execute(
                "SELECT * FROM helmet_readings WHERE device_id = ? ORDER BY id DESC LIMIT ?",
                (device_id, limit),
            ).fetchall()

    @router.post("/api/readings")
    async def post_reading(request: Request) -> dict[str, bool]:
        key = os.environ.get("MINEGUARD_HELMET_API_KEY") or os.environ.get("API_KEY")
        if key:
            supplied = request.headers.get("x-api-key", "")
            if not secrets.compare_digest(supplied.encode(), key.encode()):
                raise HTTPException(status_code=401, detail="Bad or missing API key")
        elif os.environ.get("MINEGUARD_ALLOW_UNAUTHENTICATED_READINGS") != "1":
            raise HTTPException(status_code=503, detail="Helmet ingest is disabled")

        packet = bytearray()
        async for chunk in request.stream():
            if len(packet) + len(chunk) > MAX_PACKET_BYTES:
                raise HTTPException(status_code=413, detail="Helmet packet exceeds 100 KiB")
            packet.extend(chunk)
        try:
            reading = HelmetReading.model_validate_json(packet)
        except ValidationError as exc:
            raise HTTPException(status_code=422, detail=exc.errors(include_context=False, include_input=False)) from exc
        await run_in_threadpool(save_reading, reading)
        return {"ok": True}

    @router.get("/api/latest")
    def latest_reading(response: Response, device_id: Annotated[DeviceId | None, Query()] = None) -> dict:
        response.headers["Cache-Control"] = "no-store"
        rows = read_rows(device_id, 1)
        if not rows:
            return {"empty": True}
        packet = as_packet(rows[0])
        # A clock adjustment must not make an old reading appear fresh.
        age = reading_timestamp() - packet["received_at"]
        return {**packet, "age_ms": age if age >= 0 else None}

    @router.get("/api/helmet/history")
    def helmet_history(
        response: Response,
        device_id: Annotated[DeviceId | None, Query()] = None,
        limit: Annotated[int, Query(ge=1, le=HISTORY_SIZE)] = HISTORY_SIZE,
    ) -> list[dict]:
        response.headers["Cache-Control"] = "no-store"
        return [as_packet(row) for row in reversed(read_rows(device_id, limit))]

    return router
