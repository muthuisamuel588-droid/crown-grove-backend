#!/usr/bin/env python3
"""Pack a rebuilt classes.dex + assets/index.html into the aapt base APK.

Keeps AndroidManifest.xml / resources.arsc uncompressed and 4-byte aligned.
Usage: pack_apk.py base.apk path/to/classes.dex path/to/index.html out.apk
"""
import struct
import sys
import zipfile
import zlib


def read_apk(path):
    z = zipfile.ZipFile(path)
    items = []
    for info in z.infolist():
        if info.is_dir():
            continue
        name = info.filename
        if name.startswith("META-INF/"):
            continue
        items.append((name.encode("utf-8"), z.read(name), info.compress_type, info.external_attr))
    z.close()
    return items


def write_aligned_zip(items, dst_path, alignment=4):
    out = open(dst_path, "wb")
    central = []
    for name_bytes, data, method, external_attr in items:
        comp = zlib.compress(data, 9)[2:-4] if method == 8 else data
        crc = zlib.crc32(data) & 0xFFFFFFFF
        extra = b""
        if method == 0:
            pad = (-(out.tell() + 30 + len(name_bytes))) % alignment
            extra = b"\x00" * pad
        local = struct.pack(
            "<IHHHHHIIIHH", 0x04034B50, 20, 0, method, 0, 0, crc,
            len(comp), len(data), len(name_bytes), len(extra),
        )
        offset = out.tell()
        out.write(local)
        out.write(name_bytes)
        out.write(extra)
        out.write(comp)
        central.append((name_bytes, crc, len(comp), len(data), offset, extra, method, external_attr))
    cd_start = out.tell()
    for name_bytes, crc, comp_size, uncomp_size, offset, extra, method, external_attr in central:
        ce = struct.pack(
            "<IHHHHHHIIIHHHHHII", 0x02014B50, 20, 20, 0, method, 0, 0, crc,
            comp_size, uncomp_size, len(name_bytes), len(extra), 0, 0, 0,
            external_attr, offset,
        )
        out.write(ce)
        out.write(name_bytes)
        out.write(extra)
    cd_size = out.tell() - cd_start
    eocd = struct.pack(
        "<IHHHHIIH", 0x06054B50, 0, 0, len(central), len(central), cd_size, cd_start, 0
    )
    out.write(eocd)
    out.close()


def main():
    if len(sys.argv) != 5:
        raise SystemExit("usage: pack_apk.py base.apk classes.dex index.html out.apk")
    base_apk, dex_path, html_path, out_path = sys.argv[1:5]
    items = []
    for name, data, method, attr in read_apk(base_apk):
        if name in (b"classes.dex", b"assets/index.html"):
            continue
        items.append((name, data, method, attr))
    with open(dex_path, "rb") as f:
        items.append((b"classes.dex", f.read(), zipfile.ZIP_DEFLATED, 0))
    with open(html_path, "rb") as f:
        items.append((b"assets/index.html", f.read(), zipfile.ZIP_DEFLATED, 0))
    write_aligned_zip(items, out_path)
    print("packed:", out_path)


if __name__ == "__main__":
    main()
