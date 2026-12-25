#!/usr/bin/env python3
"""Expose the TV's gamepad state as a Linux SDL-compatible virtual controller."""

import fcntl
import json
import os
import signal
import struct
import sys
import time


EV_SYN = 0
EV_KEY = 1
EV_ABS = 3
SYN_REPORT = 0
ABS_X = 0
ABS_Y = 1
BTN_SOUTH = 0x130
BTN_EAST = 0x131
BTN_NORTH = 0x133
BTN_WEST = 0x134
BTN_TL = 0x136
BTN_TR = 0x137
BTN_SELECT = 0x13A
BTN_START = 0x13B
BTN_DPAD_UP = 0x220
BTN_DPAD_DOWN = 0x221
BTN_DPAD_LEFT = 0x222
BTN_DPAD_RIGHT = 0x223


def iow(number, size):
    return (1 << 30) | (size << 16) | (ord("U") << 8) | number


UI_DEV_CREATE = (ord("U") << 8) | 1
UI_DEV_DESTROY = (ord("U") << 8) | 2
UI_DEV_SETUP = iow(3, 92)
UI_ABS_SETUP = iow(4, 28)
UI_SET_EVBIT = iow(100, 4)
UI_SET_KEYBIT = iow(101, 4)
UI_SET_ABSBIT = iow(103, 4)

BUTTON_CODES = {
    "up": BTN_DPAD_UP,
    "down": BTN_DPAD_DOWN,
    "left": BTN_DPAD_LEFT,
    "right": BTN_DPAD_RIGHT,
    "cross": BTN_SOUTH,
    "circle": BTN_EAST,
    "triangle": BTN_NORTH,
    "square": BTN_WEST,
    "l": BTN_TL,
    "r": BTN_TR,
    "select": BTN_SELECT,
    "start": BTN_START,
}


def configure_device(device_fd):
    for event_type in (EV_KEY, EV_ABS):
        fcntl.ioctl(device_fd, UI_SET_EVBIT, struct.pack("i", event_type))
    for code in BUTTON_CODES.values():
        fcntl.ioctl(device_fd, UI_SET_KEYBIT, struct.pack("i", code))
    for code in (ABS_X, ABS_Y):
        fcntl.ioctl(device_fd, UI_SET_ABSBIT, struct.pack("i", code))
        abs_info = struct.pack("=H2xiiiiii", code, 0, -32768, 32767, 0, 0, 0)
        fcntl.ioctl(device_fd, UI_ABS_SETUP, abs_info)
    setup = struct.pack("=HHHH80sI", 3, 0x045E, 0x028E, 1, b"Filen Cloud PSP Gamepad", 0)
    fcntl.ioctl(device_fd, UI_DEV_SETUP, setup)
    fcntl.ioctl(device_fd, UI_DEV_CREATE)


def write_event(device_fd, event_type, code, value):
    now = time.time()
    seconds = int(now)
    micros = int((now - seconds) * 1000000)
    event = struct.pack("@llHHi", seconds, micros, event_type, code, value)
    os.write(device_fd, event)


def process_state(device_fd, payload, previous):
    buttons = payload.get("buttons")
    axes = payload.get("axes")
    if not isinstance(buttons, dict) or not isinstance(axes, dict):
        return previous
    for name, code in BUTTON_CODES.items():
        pressed = bool(buttons.get(name, False))
        if previous.get(name) != pressed:
            write_event(device_fd, EV_KEY, code, 1 if pressed else 0)
            previous[name] = pressed
    for name, code in (("x", ABS_X), ("y", ABS_Y)):
        try:
            value = float(axes.get(name, 0))
        except (TypeError, ValueError):
            value = 0
        value = max(-1.0, min(1.0, value))
        scaled = int(value * 32767)
        if previous.get("axis_" + name) != scaled:
            write_event(device_fd, EV_ABS, code, scaled)
            previous["axis_" + name] = scaled
    write_event(device_fd, EV_SYN, SYN_REPORT, 0)
    return previous


def main():
    device_fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
    try:
        configure_device(device_fd)
        print("READY", flush=True)
        previous = {}
        for line in sys.stdin:
            try:
                payload = json.loads(line)
            except (TypeError, ValueError):
                continue
            if isinstance(payload, dict) and payload.get("type") == "stop":
                break
            if isinstance(payload, dict):
                previous = process_state(device_fd, payload, previous)
    finally:
        try:
            fcntl.ioctl(device_fd, UI_DEV_DESTROY)
        except OSError:
            pass
        os.close(device_fd)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda _signum, _frame: sys.exit(0))
    try:
        main()
    except Exception as error:
        print("Unable to create virtual gamepad: " + str(error), file=sys.stderr, flush=True)
        sys.exit(1)
