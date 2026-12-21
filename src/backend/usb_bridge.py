"""Forward ESP32 USB serial telemetry from a laptop to the MineGuard API."""

from __future__ import annotations

import argparse
import json
import logging
import os
import time
from collections.abc import Iterator
from queue import Empty, Queue
from threading import Event, Thread
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

import serial
from pydantic import ValidationError
from serial.tools import list_ports

from .helmet import MAX_PACKET_BYTES, HelmetReading


log = logging.getLogger("mineguard.usb")
MAX_QUEUE_AGE_SECONDS = 2


def usb_id(value: str) -> tuple[int, int]:
    try:
        vendor, product = value.split(":")
        if len(vendor) == len(product) == 4:
            return int(vendor, 16), int(product, 16)
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("use the USB ID shown by --list-ports, for example 303A:1001")


def find_ports(identifier: tuple[int, int], serial_number: str | None) -> list[str]:
    return [
        port.device
        for port in list_ports.comports()
        if (port.vid, port.pid) == identifier
        and (serial_number is None or port.serial_number == serial_number)
    ]


def read_packets(port: serial.Serial) -> Iterator[HelmetReading]:
    partial = bytearray()
    oversized = False
    while True:
        chunk = port.read_until(b"\n", 4096)
        if not chunk:
            continue
        complete = chunk.endswith(b"\n")
        fragment = chunk[:-1] if complete else chunk
        if not oversized:
            oversized = len(partial) + len(fragment) > MAX_PACKET_BYTES
            if not oversized:
                partial.extend(fragment)
        if not complete:
            continue
        if not oversized:
            try:
                reading = HelmetReading.model_validate_json(partial)
            except ValidationError:
                # Firmware boot and debug messages can share the serial port.
                pass
            else:
                yield reading
        partial.clear()
        oversized = False


class NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Keep the ingest credential on the configured base station.
        return None


def api_endpoint(origin: str) -> str:
    url = urlsplit(origin)
    if (
        not url.hostname
        or url.username is not None
        or url.password is not None
        or url.path not in ("", "/")
        or url.query
        or url.fragment
    ):
        raise ValueError("enter the FastAPI base URL without credentials, a path, or a query")
    if url.scheme != "https" and not (url.scheme == "http" and url.hostname in {"localhost", "127.0.0.1", "::1"}):
        raise ValueError("use HTTPS for a remote FastAPI base URL")
    return origin.rstrip("/") + "/api/readings"


def forward_latest(endpoint: str, key: str, pending: Queue[tuple[float, HelmetReading]], stop: Event) -> None:
    opener = build_opener(NoRedirects())
    previous_status = None
    while not stop.is_set():
        try:
            received, packet = pending.get(timeout=0.5)
        except Empty:
            continue
        if stop.is_set() or time.monotonic() - received > MAX_QUEUE_AGE_SECONDS:
            continue
        request = Request(
            endpoint,
            data=packet.model_dump_json().encode(),
            headers={"Content-Type": "application/json", "x-api-key": key},
            method="POST",
        )
        try:
            with opener.open(request, timeout=3) as response:
                result = json.loads(response.read(4096))
            if not isinstance(result, dict) or result.get("ok") is not True:
                raise ValueError("unexpected response")
            status = "The base station is receiving USB readings."
        except HTTPError as error:
            status = f"The base station rejected the reading (HTTP {error.code})."
            error.close()
        except (URLError, OSError, ValueError):
            status = "Unable to forward USB readings to the base station."
        if status != previous_status:
            log.info(status)
            previous_status = status


def drop_pending(pending: Queue[tuple[float, HelmetReading]]) -> None:
    try:
        pending.get_nowait()
    except Empty:
        pass


def watch_serial(args: argparse.Namespace, pending: Queue[tuple[float, HelmetReading]]) -> None:
    last_notice = None
    while True:
        devices = [args.port] if args.port else find_ports(args.usb_id, args.usb_serial)
        if len(devices) == 1:
            port = serial.Serial(baudrate=args.baud, timeout=0.25)
            port.port = devices[0]
            port.dtr = False
            port.rts = False
            try:
                with port:
                    port.reset_input_buffer()
                    log.info("Opened %s. Waiting for MineGuard telemetry.", port.port)
                    last_notice = None
                    for reading in read_packets(port):
                        # Never queue a backlog to replay after a slow request or an outage.
                        drop_pending(pending)
                        pending.put_nowait((time.monotonic(), reading))
            except (serial.SerialException, OSError):
                drop_pending(pending)
            notice = f"Waiting for {devices[0]} to become available."
        elif devices:
            notice = "Multiple USB ports match. Specify --usb-serial or --port to choose the helmet."
        else:
            notice = "Waiting for the configured USB device."
        if notice != last_notice:
            log.info(notice)
            last_notice = notice
        time.sleep(1)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    selector = parser.add_mutually_exclusive_group(required=True)
    selector.add_argument("--list-ports", action="store_true", help="show serial ports and USB identifiers")
    selector.add_argument("--port", help="select a serial port, such as COM5 or /dev/cu.usbmodem1101")
    selector.add_argument("--usb-id", type=usb_id, metavar="VID:PID", help="detect a matching USB serial port")
    parser.add_argument("--usb-serial", help="distinguish boards sharing the same USB ID")
    parser.add_argument("--baud", type=int, default=115200, help="firmware serial speed (default: 115200)")
    parser.add_argument("--server", default="http://127.0.0.1:8080", help="FastAPI base URL")
    args = parser.parse_args()
    if args.list_ports:
        for port in list_ports.comports():
            identifier = f"{port.vid:04X}:{port.pid:04X}" if port.vid is not None and port.pid is not None else "—"
            print(f"{port.device}\tUSB ID {identifier}\tSerial {port.serial_number or '—'}")
        return
    if args.usb_serial is not None and args.usb_id is None:
        parser.error("--usb-serial requires --usb-id")
    if args.baud <= 0:
        parser.error("--baud must be positive")
    try:
        endpoint = api_endpoint(args.server)
    except ValueError as error:
        parser.error(str(error))
    key = os.environ.get("MINEGUARD_HELMET_API_KEY") or os.environ.get("API_KEY")
    if not key:
        parser.error("set MINEGUARD_HELMET_API_KEY to the ingest key configured on the base station")

    logging.basicConfig(level=logging.INFO, format="%(message)s")
    pending = Queue(maxsize=1)
    stop = Event()
    uploader = Thread(target=forward_latest, args=(endpoint, key, pending, stop), daemon=True)
    uploader.start()
    try:
        watch_serial(args, pending)
    except KeyboardInterrupt:
        log.info("USB telemetry stopped.")
    finally:
        stop.set()
        uploader.join(timeout=3)


if __name__ == "__main__":
    main()
