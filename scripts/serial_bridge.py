#!/usr/bin/env python3
"""
BoardPilot Serial Bridge
Supports:
  1. pyserial (if installed) for full cross-platform serial support
  2. Python stdlib POSIX termios fallback on Linux/macOS (zero dependencies)

Usage:
  python3 scripts/serial_bridge.py list
  python3 scripts/serial_bridge.py open <port> <baudrate> [databits] [parity] [stopbits]
"""

import glob
import json
import os
import select
import sys
import threading

HAS_PYSERIAL = False
try:
    import serial  # type: ignore
    import serial.tools.list_ports  # type: ignore
    HAS_PYSERIAL = True
except ImportError:
    pass


def list_ports():
    ports = []
    if HAS_PYSERIAL:
        for p in serial.tools.list_ports.comports():
            ports.append({
                "path": p.device,
                "description": p.description or p.device,
                "manufacturer": p.manufacturer or "",
                "hwid": p.hwid or "",
                "backend": "pyserial",
            })
    else:
        patterns = [
            "/dev/ttyUSB*",
            "/dev/ttyACM*",
            "/dev/ttyAMA*",
            "/dev/ttyS[0-9]*",
            "/dev/cu.usb*",
            "/dev/cu.SLAB*",
            "/dev/cu.wchusbserial*",
            "/dev/rfcomm*",
        ]
        seen = set()
        for pat in patterns:
            for path in sorted(glob.glob(pat)):
                if path in seen:
                    continue
                seen.add(path)
                if os.path.exists(path):
                    ports.append({
                        "path": path,
                        "description": os.path.basename(path),
                        "manufacturer": "",
                        "hwid": "",
                        "backend": "posix-termios",
                    })
    print(json.dumps({"backend": "pyserial" if HAS_PYSERIAL else "posix-termios", "ports": ports}))


def open_pyserial(port, baudrate, databits=8, parity="N", stopbits=1):
    if os.name == "nt":
        import msvcrt

        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)

    ser = serial.Serial()
    ser.port = port
    ser.baudrate = int(baudrate)
    ser.bytesize = int(databits)
    ser.parity = parity.upper()
    ser.stopbits = float(stopbits)
    ser.timeout = 0.05
    ser.rtscts = False
    ser.dsrdtr = False
    ser.xonxoff = False
    ser.dtr = False
    ser.rts = False
    ser.open()
    stop = threading.Event()

    def reader():
        while not stop.is_set():
            try:
                data = ser.read(ser.in_waiting or 1)
                if data:
                    if ser.in_waiting:
                        data += ser.read(ser.in_waiting)
                    sys.stdout.buffer.write(data)
                    sys.stdout.buffer.flush()
            except Exception as e:
                sys.stderr.write(f"[serial_bridge] read error: {e}\n")
                sys.stderr.flush()
                stop.set()
                break

    t = threading.Thread(target=reader, daemon=True)
    t.start()

    try:
        stdin_fd = sys.stdin.fileno()
        while not stop.is_set():
            chunk = os.read(stdin_fd, 4096)
            if not chunk:
                break
            ser.write(chunk)
            ser.flush()
    except OSError:
        pass
    finally:
        stop.set()
        try:
            ser.close()
        except Exception:
            pass


def open_posix(port, baudrate, databits=8, parity="N", stopbits=1):
    import termios

    fd = os.open(port, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    try:
        attrs = termios.tcgetattr(fd)
        # Raw mode
        attrs[0] = 0  # iflag
        attrs[1] = 0  # oflag
        attrs[2] = termios.CREAD | termios.CLOCAL
        attrs[3] = 0  # lflag

        # Data bits
        cs_map = {5: termios.CS5, 6: termios.CS6, 7: termios.CS7, 8: termios.CS8}
        attrs[2] |= cs_map.get(int(databits), termios.CS8)

        # Parity
        p = parity.upper()
        if p == "E":
            attrs[2] |= termios.PARENB
        elif p == "O":
            attrs[2] |= termios.PARENB | termios.PARODD

        # Stop bits
        if float(stopbits) == 2:
            attrs[2] |= termios.CSTOPB

        # Baud rate
        baud_name = f"B{int(baudrate)}"
        if hasattr(termios, baud_name):
            baud_val = getattr(termios, baud_name)
            attrs[4] = baud_val
            attrs[5] = baud_val

        attrs[6][termios.VMIN] = 0
        attrs[6][termios.VTIME] = 1
        termios.tcsetattr(fd, termios.TCSANOW, attrs)
    except termios.error:
        # PTY or pseudo device may not support all serial ioctls
        pass

    stdin_fd = sys.stdin.fileno()
    try:
        while True:
            r, _, _ = select.select([fd, stdin_fd], [], [], 0.2)
            if fd in r:
                try:
                    data = os.read(fd, 4096)
                    if data:
                        sys.stdout.buffer.write(data)
                        sys.stdout.buffer.flush()
                except BlockingIOError:
                    pass
                except OSError as e:
                    sys.stderr.write(f"[serial_bridge] device error: {e}\n")
                    sys.stderr.flush()
                    break
            if stdin_fd in r:
                chunk = os.read(stdin_fd, 4096)
                if not chunk:
                    break
                os.write(fd, chunk)
    finally:
        try:
            os.close(fd)
        except Exception:
            pass


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("Usage: serial_bridge.py <list|open> ...\n")
        sys.exit(1)

    cmd = sys.argv[1]
    if cmd == "list":
        list_ports()
        return

    if cmd == "open":
        if len(sys.argv) < 4:
            sys.stderr.write("Usage: serial_bridge.py open <port> <baudrate> [databits] [parity] [stopbits]\n")
            sys.exit(1)
        port = sys.argv[2]
        baudrate = int(sys.argv[3])
        databits = int(sys.argv[4]) if len(sys.argv) > 4 else 8
        parity = sys.argv[5] if len(sys.argv) > 5 else "N"
        stopbits = float(sys.argv[6]) if len(sys.argv) > 6 else 1

        if HAS_PYSERIAL:
            open_pyserial(port, baudrate, databits, parity, stopbits)
        else:
            open_posix(port, baudrate, databits, parity, stopbits)
        return

    sys.stderr.write(f"Unknown command: {cmd}\n")
    sys.exit(1)


if __name__ == "__main__":
    main()
