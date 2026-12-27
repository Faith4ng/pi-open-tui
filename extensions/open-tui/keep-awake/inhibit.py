#!/usr/bin/env python3
"""Hold Niri's D-Bus idle inhibitor until the parent closes stdin.

Use the system's existing libsystemd rather than adding a Python D-Bus dependency.
Each Pi process owns its own connection, so concurrent agents are independent and
an abruptly killed parent cannot leave a permanent inhibitor behind.
"""

import ctypes
import ctypes.util
import os
import signal
import sys


def main():
    library = ctypes.util.find_library("systemd")
    if not library and os.path.exists("/run/current-system/sw/lib/libsystemd.so.0"):
        library = "/run/current-system/sw/lib/libsystemd.so.0"
    if not library:
        raise RuntimeError("libsystemd is unavailable")
    lib = ctypes.CDLL(library)
    pointer = ctypes.c_void_p
    lib.sd_bus_open_user.argtypes = [ctypes.POINTER(pointer)]
    lib.sd_bus_open_user.restype = ctypes.c_int
    lib.sd_bus_call_method.argtypes = [
        pointer, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p,
        ctypes.c_char_p, pointer, ctypes.POINTER(pointer), ctypes.c_char_p,
    ]
    lib.sd_bus_call_method.restype = ctypes.c_int
    lib.sd_bus_message_read.argtypes = [pointer, ctypes.c_char_p]
    lib.sd_bus_message_read.restype = ctypes.c_int
    lib.sd_bus_message_unref.argtypes = [pointer]
    lib.sd_bus_message_unref.restype = pointer
    lib.sd_bus_unref.argtypes = [pointer]
    lib.sd_bus_unref.restype = pointer

    def check(result):
        if result < 0:
            raise OSError(-result, os.strerror(-result))

    bus = pointer()
    reply = pointer()
    cookie = ctypes.c_uint32()
    inhibited = False

    def call(method, signature, *args):
        return lib.sd_bus_call_method(
            bus, b"org.freedesktop.ScreenSaver", b"/org/freedesktop/ScreenSaver",
            b"org.freedesktop.ScreenSaver", method, None, ctypes.byref(reply),
            signature, *args,
        )

    def terminate(_signum, _frame):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, terminate)
    try:
        check(lib.sd_bus_open_user(ctypes.byref(bus)))
        check(call(b"Inhibit", b"ss", b"Pi Agent", b"Agent is working"))
        check(lib.sd_bus_message_read(reply, b"u", ctypes.byref(cookie)))
        inhibited = True
        lib.sd_bus_message_unref(reply)
        reply = pointer()
        print("ready", flush=True)
        # EOF also occurs if Pi crashes or is killed; no timers or polling needed.
        sys.stdin.buffer.read()
    finally:
        lib.sd_bus_message_unref(reply)
        reply = pointer()
        if inhibited:
            call(b"UnInhibit", b"u", cookie)
            lib.sd_bus_message_unref(reply)
        lib.sd_bus_unref(bus)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"Pi idle inhibitor: {error}", file=sys.stderr)
        sys.exit(1)
