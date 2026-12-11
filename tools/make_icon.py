#!/usr/bin/env python3
"""Makes the notification icon (a 128 x 128 PNG: a green dot on dark) with the Python standard library only.

Run:  python3 tools/make_icon.py icons/icon128.png     write the icon
      python3 tools/make_icon.py --check FILE          FILE is a .png, or a .zip that must hold axiom-signal-dot/icons/icon128.png
      python3 tools/make_icon.py --selftest            checks that the generator's own output is a 128 px PNG

zip.yml makes the icon before packing and checks the zip. The Make a zip page (zipper.html) draws the same icon in the browser,
so both packaging paths ship it."""
import os, struct, sys, zipfile, zlib

SIG = b"\x89PNG\r\n\x1a\n"
SIZE = 128
BG, FG = (13, 19, 31), (34, 211, 107)
IN_ZIP = "axiom-signal-dot/icons/icon128.png"


def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def make_png(size=SIZE):
    mid, r = (size - 1) / 2.0, size * 0.34
    raw = bytearray()
    for y in range(size):
        raw.append(0)                                        # filter type: none
        for x in range(size):
            inside = (x - mid) ** 2 + (y - mid) ** 2 <= r * r
            raw += bytes(FG if inside else BG)
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)   # 8-bit RGB
    return SIG + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b"")


def check_png(data):
    if data[:8] != SIG or data[12:16] != b"IHDR":
        raise ValueError("not a PNG file")
    w, h = struct.unpack(">II", data[16:24])
    if (w, h) != (SIZE, SIZE):
        raise ValueError(f"icon is {w} x {h}, expected {SIZE} x {SIZE}")


def main(argv):
    try:
        if argv == ["--selftest"]:
            check_png(make_png()); print("icon generator ok")
        elif len(argv) == 2 and argv[0] == "--check":
            f = argv[1]
            if f.endswith(".zip"):
                with zipfile.ZipFile(f) as z:
                    if IN_ZIP not in z.namelist():
                        raise ValueError(f"{IN_ZIP} is missing from {f}")
                    data = z.read(IN_ZIP)
            else:
                with open(f, "rb") as fh:
                    data = fh.read()
            check_png(data); print("icon ok:", f)
        elif len(argv) == 1:
            d = os.path.dirname(argv[0])
            if d:
                os.makedirs(d, exist_ok=True)
            with open(argv[0], "wb") as fh:
                fh.write(make_png())
            print("wrote", argv[0])
        else:
            print(__doc__); return 2
    except (ValueError, OSError, zipfile.BadZipFile) as e:
        print("FAIL:", e); return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
