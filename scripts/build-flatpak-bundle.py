#!/usr/bin/env python3
import argparse
import base64
import concurrent.futures
import hashlib
import lzma
import os
import struct
import subprocess
import sys
import time

import gi

gi.require_version("OSTree", "1.0")
from gi.repository import Gio, GLib, OSTree

OP_OPEN_SPLICE_AND_CLOSE = 0x53
LARGE_PART_THRESHOLD = 32 * 1024 * 1024


def write_varint(value: int) -> bytes:
    out = bytearray()
    while True:
        chunk = value & 0x7F
        value >>= 7
        if value:
            out.append(chunk | 0x80)
        else:
            out.append(chunk)
            return bytes(out)


def be32_as_host_u32(value: int) -> int:
    return struct.unpack("=I", struct.pack(">I", value))[0]


def be64_as_host_u64(value: int) -> int:
    return struct.unpack("=Q", struct.pack(">Q", value))[0]


def ostree_b64(checksum_bytes: bytes) -> str:
    return base64.b64encode(checksum_bytes).decode("ascii").replace("/", "_").rstrip("=")


def read_gio_file(gfile: Gio.File) -> bytes | None:
    if not gfile.query_exists(None):
        return None
    stream = gfile.read(None)
    chunks: list[bytes] = []
    try:
        while True:
            data = stream.read_bytes(1024 * 1024, None)
            if data.get_size() == 0:
                break
            chunks.append(data.get_data())
    finally:
        stream.close(None)
    return b"".join(chunks)


def compress_xz(payload: bytes, preset: int, threads: int) -> bytes:
    if threads > 1 and len(payload) >= LARGE_PART_THRESHOLD:
        result = subprocess.run(
            ["xz", f"-{preset}", f"-T{threads}", "--block-size=4MiB", "-c"],
            input=payload,
            capture_output=True,
            check=True,
        )
        return result.stdout
    return lzma.compress(
        payload,
        format=lzma.FORMAT_XZ,
        check=lzma.CHECK_CRC64,
        preset=preset,
    )


def build_bundle(
    *,
    repo_path: str,
    output_path: str,
    app_id: str,
    arch: str,
    branch: str,
    repo_url: str,
    runtime_repo: str,
    preset: int,
    workers: int,
    max_chunk_mb: int,
) -> None:
    started = time.monotonic()
    repo = OSTree.Repo.new(Gio.File.new_for_path(repo_path))
    repo.open(None)

    ref = f"app/{app_id}/{arch}/{branch}"
    ok, rev = repo.resolve_rev(ref, False)
    if not ok or not rev:
        raise RuntimeError(f"Failed to resolve ref {ref} in {repo_path}")

    ok, commit_v, _ = repo.load_commit(rev)
    if not ok:
        raise RuntimeError(f"Failed to load commit {rev}")
    rev_bytes = bytes.fromhex(rev)

    ok, root, _ = repo.read_commit(rev, None)
    if not ok:
        raise RuntimeError(f"Failed to read commit tree {rev}")

    meta_bytes = read_gio_file(root.get_child("metadata"))
    if meta_bytes is None:
        raise RuntimeError("Missing /metadata in exported Flatpak commit")
    metadata_str = meta_bytes.decode("utf-8")

    ok, reachable = repo.traverse_commit(rev, 0, None)
    if not ok:
        raise RuntimeError(f"Failed to traverse commit {rev}")

    meta_objs: list[tuple[OSTree.ObjectType, int, str]] = []
    file_objs: list[tuple[OSTree.ObjectType, int, str]] = []
    for key_v in reachable.keys():
        csum_hex, otype_int = key_v.unpack()
        otype = OSTree.ObjectType(otype_int)
        if otype == OSTree.ObjectType.COMMIT:
            continue
        if otype == OSTree.ObjectType.FILE:
            file_objs.append((otype, otype_int, csum_hex))
        else:
            meta_objs.append((otype, otype_int, csum_hex))

    meta_objs.sort(key=lambda item: (item[1], item[2]))
    file_objs.sort(key=lambda item: (item[1], item[2]))
    all_objs = meta_objs + file_objs

    max_chunk = max_chunk_mb * 1024 * 1024
    parts_raw: list[tuple[bytes, bytes, int]] = []

    cur_objs = bytearray()
    cur_modes: list[tuple[int, int, int]] = []
    cur_mode_map: dict[tuple[int, int, int], int] = {}
    cur_xattrs: list[list[tuple[bytes, bytes]]] = []
    cur_xattr_map: dict[tuple[tuple[bytes, bytes], ...], int] = {}
    cur_data = bytearray()
    cur_ops = bytearray()
    installed_size = 0

    def flush_part() -> None:
        nonlocal cur_objs, cur_modes, cur_mode_map, cur_xattrs, cur_xattr_map, cur_data, cur_ops
        if not cur_objs:
            return
        part_payload = GLib.Variant.new_tuple(
            GLib.Variant("a(uuu)", cur_modes),
            GLib.Variant("aa(ayay)", cur_xattrs),
            GLib.Variant.new_from_bytes(GLib.VariantType.new("ay"), GLib.Bytes.new(bytes(cur_data)), True),
            GLib.Variant.new_from_bytes(GLib.VariantType.new("ay"), GLib.Bytes.new(bytes(cur_ops)), True),
        )
        payload_bytes = bytes(part_payload.get_data_as_bytes().get_data())
        parts_raw.append((bytes(cur_objs), payload_bytes, len(payload_bytes)))
        cur_objs = bytearray()
        cur_modes = []
        cur_mode_map = {}
        cur_xattrs = []
        cur_xattr_map = {}
        cur_data = bytearray()
        cur_ops = bytearray()

    for otype, otype_int, csum_hex in all_objs:
        csum_bytes = bytes.fromhex(csum_hex)
        if otype != OSTree.ObjectType.FILE:
            ok, variant = repo.load_variant(otype, csum_hex)
            if not ok:
                raise RuntimeError(f"Failed to load metadata object {csum_hex}")
            content = bytes(variant.get_data_as_bytes().get_data())
            if cur_objs and len(cur_data) + len(content) > max_chunk:
                flush_part()
            offset = len(cur_data)
            cur_data.extend(content)
            cur_objs.append(otype_int)
            cur_objs.extend(csum_bytes)
            cur_ops.append(OP_OPEN_SPLICE_AND_CLOSE)
            cur_ops.extend(write_varint(len(content)))
            cur_ops.extend(write_varint(offset))
        else:
            ok, stream, finfo, xattrs_v = repo.load_file(csum_hex, None)
            if not ok:
                raise RuntimeError(f"Failed to load file object {csum_hex}")
            uid = finfo.get_attribute_uint32("unix::uid")
            gid = finfo.get_attribute_uint32("unix::gid")
            mode = finfo.get_attribute_uint32("unix::mode")
            xattrs_tuple = tuple(
                (bytes(entry[0]), bytes(entry[1])) for entry in (xattrs_v.unpack() if xattrs_v else [])
            )
            if finfo.get_file_type() == Gio.FileType.SYMBOLIC_LINK:
                content = finfo.get_symlink_target().encode("utf-8")
            else:
                chunks: list[bytes] = []
                try:
                    while True:
                        chunk = stream.read_bytes(1024 * 1024, None)
                        if chunk.get_size() == 0:
                            break
                        chunks.append(chunk.get_data())
                finally:
                    stream.close(None)
                content = b"".join(chunks)
                installed_size += len(content)

            if cur_objs and len(cur_data) + len(content) > max_chunk:
                flush_part()

            mode_key = (uid, gid, mode)
            mode_idx = cur_mode_map.get(mode_key)
            if mode_idx is None:
                mode_idx = len(cur_modes)
                cur_modes.append(
                    (be32_as_host_u32(uid), be32_as_host_u32(gid), be32_as_host_u32(mode))
                )
                cur_mode_map[mode_key] = mode_idx

            xattr_idx = cur_xattr_map.get(xattrs_tuple)
            if xattr_idx is None:
                xattr_idx = len(cur_xattrs)
                cur_xattrs.append(list(xattrs_tuple))
                cur_xattr_map[xattrs_tuple] = xattr_idx

            offset = len(cur_data)
            cur_data.extend(content)
            cur_objs.append(otype_int)
            cur_objs.extend(csum_bytes)
            cur_ops.append(OP_OPEN_SPLICE_AND_CLOSE)
            cur_ops.extend(write_varint(mode_idx))
            cur_ops.extend(write_varint(xattr_idx))
            cur_ops.extend(write_varint(len(content)))
            cur_ops.extend(write_varint(offset))

    flush_part()

    delta_prefix = ostree_b64(rev_bytes)
    delta_key_base = f"deltas/{delta_prefix[:2]}/{delta_prefix[2:]}"

    def compress_part(item: tuple[int, tuple[bytes, bytes, int]], threads: int):
        idx, (objs_bytes, payload_bytes, usize) = item
        compressed = compress_xz(payload_bytes, preset, threads)
        part_v = GLib.Variant.new_tuple(
            GLib.Variant.new_byte(ord("x")),
            GLib.Variant.new_from_bytes(GLib.VariantType.new("ay"), GLib.Bytes.new(compressed), True),
        )
        part_bytes = bytes(part_v.get_data_as_bytes().get_data())
        csum = hashlib.sha256(part_bytes).digest()
        return idx, objs_bytes, usize, part_v, csum, len(part_bytes)

    compressed_results: list[tuple | None] = [None] * len(parts_raw)
    small_items: list[tuple[int, tuple[bytes, bytes, int]]] = []
    for item in enumerate(parts_raw):
        if len(item[1][1]) >= LARGE_PART_THRESHOLD:
            res = compress_part(item, workers)
            compressed_results[res[0]] = res
        else:
            small_items.append(item)

    if small_items:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            for res in pool.map(lambda it: compress_part(it, 1), small_items):
                compressed_results[res[0]] = res

    meta_dict: dict[str, GLib.Variant] = {
        "flatpak": GLib.Variant("u", 0xE5890001),
        "ref": GLib.Variant("s", ref),
        "metadata": GLib.Variant("s", metadata_str),
        "origin": GLib.Variant("s", repo_url),
        "runtime-repo": GLib.Variant("s", runtime_repo),
        "collection-id": GLib.Variant("s", ""),
        "ostree.endianness": GLib.Variant("y", ord("l") if sys.byteorder == "little" else ord("B")),
    }
    appdata_bytes = read_gio_file(
        root.resolve_relative_path(f"files/share/app-info/xmls/{app_id}.xml.gz")
    )
    if appdata_bytes:
        meta_dict["appdata"] = GLib.Variant.new_from_bytes(
            GLib.VariantType.new("ay"), GLib.Bytes.new(appdata_bytes), True
        )
    for size in (64, 128):
        icon_bytes = read_gio_file(
            root.resolve_relative_path(f"export/share/icons/hicolor/{size}x{size}/apps/{app_id}.png")
        )
        if icon_bytes:
            meta_dict[f"icon-{size}"] = GLib.Variant.new_from_bytes(
                GLib.VariantType.new("ay"), GLib.Bytes.new(icon_bytes), True
            )

    for res in compressed_results:
        assert res is not None
        idx, _objs, _usize, part_v, _csum, _csize = res
        meta_dict[f"{delta_key_base}/{idx}"] = part_v

    meta_builder = GLib.VariantBuilder.new(GLib.VariantType.new("a{sv}"))
    for key, val in meta_dict.items():
        meta_builder.add_value(
            GLib.Variant.new_dict_entry(GLib.Variant.new_string(key), GLib.Variant.new_variant(val))
        )

    parts_builder = GLib.VariantBuilder.new(GLib.VariantType.new("a(uayttay)"))
    for res in compressed_results:
        assert res is not None
        _idx, objs_bytes, usize, _part_v, csum, csize = res
        parts_builder.add_value(
            GLib.Variant.new_tuple(
                GLib.Variant.new_uint32(0),
                GLib.Variant.new_from_bytes(GLib.VariantType.new("ay"), GLib.Bytes.new(csum), True),
                GLib.Variant.new_uint64(csize),
                GLib.Variant.new_uint64(usize),
                GLib.Variant.new_from_bytes(
                    GLib.VariantType.new("ay"), GLib.Bytes.new(objs_bytes), True
                ),
            )
        )

    superblock = GLib.Variant.new_tuple(
        meta_builder.end(),
        GLib.Variant.new_uint64(be64_as_host_u64(int(time.time()))),
        GLib.Variant.new_from_bytes(GLib.VariantType.new("ay"), GLib.Bytes.new(b""), True),
        GLib.Variant.new_from_bytes(GLib.VariantType.new("ay"), GLib.Bytes.new(rev_bytes), True),
        commit_v,
        GLib.Variant.new_from_bytes(GLib.VariantType.new("ay"), GLib.Bytes.new(b""), True),
        parts_builder.end(),
        GLib.Variant("a(yaytt)", []),
    )

    out_dir = os.path.dirname(os.path.abspath(output_path))
    os.makedirs(out_dir, exist_ok=True)
    tmp_output = f"{output_path}.{os.getpid()}.tmp"
    try:
        with open(tmp_output, "wb") as handle:
            handle.write(superblock.get_data_as_bytes().get_data())
        os.replace(tmp_output, output_path)
    finally:
        if os.path.exists(tmp_output):
            os.unlink(tmp_output)

    elapsed = time.monotonic() - started
    size_mb = os.path.getsize(output_path) / (1024 * 1024)
    print(
        f"Standalone Flatpak bundle (parallel xz -{preset}, {len(parts_raw)} parts, {size_mb:.1f} MB) finished in {elapsed:.1f}s"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Build a Flatpak single-file bundle using parallel XZ.")
    parser.add_argument("--repo", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--app-id", required=True)
    parser.add_argument("--arch", required=True)
    parser.add_argument("--branch", required=True)
    parser.add_argument("--repo-url", required=True)
    parser.add_argument("--runtime-repo", required=True)
    parser.add_argument("--preset", type=int, default=0)
    parser.add_argument("--workers", type=int, default=max(1, os.cpu_count() or 1))
    parser.add_argument("--max-chunk-mb", type=int, default=16)
    args = parser.parse_args()

    build_bundle(
        repo_path=args.repo,
        output_path=args.output,
        app_id=args.app_id,
        arch=args.arch,
        branch=args.branch,
        repo_url=args.repo_url,
        runtime_repo=args.runtime_repo,
        preset=args.preset,
        workers=args.workers,
        max_chunk_mb=args.max_chunk_mb,
    )


if __name__ == "__main__":
    main()
