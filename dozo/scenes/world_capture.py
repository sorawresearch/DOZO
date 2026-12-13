"""Verify and pin small, timestamped RGB-D observations without a device connection.

``dozo.scenes.worlds.WorldStore.create`` validates the capture posted with a new World transfer
family (``POST /api/scenes/worlds``) through ``validated_capture``; ``worlds`` and ``world_trials``
also decode review images with ``decode_png``. Images use the camera's color optical frame
(x right, y down, z forward) and pixel coordinates; ``base_from_color`` maps that frame into the
robot base in meters. Limits come from the ``limits`` section of ``configs/simulation/worlds.json``.
"""

import base64
import binascii
from datetime import datetime, timezone
import hashlib
import struct
import zlib

from .base_registration import registration_checks, rigid_transform
from .store import text_value


def decode_png(encoded, channel, limits):
    """Decode a base64 PNG with the standard library and return its bytes, metadata and scanlines.

    ``channel`` is "rgb" for 8-bit RGB or "depth" for 16-bit grayscale raw depth counts. Chunk
    checksums, the header, the end chunk and every scanline filter byte are checked; animated and
    unknown critical chunks are rejected. Returns ``(raw PNG bytes, {"sha256", "bytes", "shape",
    "dtype"}, filtered scanline bytes)`` where shape is ``[H, W, 3]`` (uint8) or ``[H, W]``
    (uint16). Raises ValueError for any malformed, oversized or unsupported image.
    """
    # Scene capture is commonly handled by the gateway's standard-library interpreter.
    # Decode only the two advertised PNG formats; the inflated scanline ceiling is
    # computed before inflation. Raw sample bytes remain in their original PNG.
    ceiling = limits["max_capture_bytes"]
    if not isinstance(encoded, str) or len(encoded) > 4 * ((ceiling + 2) // 3):
        raise ValueError("Capture exceeds the configured encoded image limit.")
    try:
        raw = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise ValueError("Upload an RGB or depth PNG as standard base64.") from exc
    if len(raw) > ceiling or not raw.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("Expected a PNG within the capture size limit.")
    header = None
    compressed = bytearray()
    offset = 8
    ended = False
    while offset + 12 <= len(raw):
        length, tag = struct.unpack_from(">I4s", raw, offset)
        end = offset + 8 + length
        if end + 4 > len(raw) or ended:
            raise ValueError("Invalid PNG chunk length or trailing data.")
        data = raw[offset + 8:end]
        if zlib.crc32(tag + data) != struct.unpack_from(">I", raw, end)[0]:
            raise ValueError("PNG failed its chunk checksum.")
        if header is None:
            if tag != b"IHDR" or length != 13:
                raise ValueError("PNG requires a valid first header.")
            width, height, bits, color, codec, filters, interlace = struct.unpack(">IIBBBBB", data)
            if (not (width and height) or width * height > limits["max_image_pixels"]
                    or (bits, color) != ((8, 2) if channel == "rgb" else (16, 0))
                    or codec or filters or interlace):
                raise ValueError("Use non-interlaced 8-bit RGB or 16-bit grayscale depth PNG.")
            header = (width, height)
        elif tag == b"IDAT":
            compressed.extend(data)
        elif tag == b"IEND":
            if length:
                raise ValueError("Invalid PNG end chunk.")
            ended = True
        # Ancillary chunks (lowercase first letter) are skipped; PLTE is harmless because
        # palette images already fail the header check.
        elif tag == b"IHDR" or tag in {b"acTL", b"fcTL", b"fdAT"} or (
                not tag[0] & 0x20 and tag != b"PLTE"):
            raise ValueError("Unsupported PNG stream or critical chunk.")
        offset = end + 4
    if not ended or offset != len(raw) or not compressed:
        raise ValueError("Incomplete PNG capture.")
    width, height = header
    stride = width * (3 if channel == "rgb" else 2) + 1
    # Cap inflation one byte past the expected size so an oversized stream fails the length check.
    inflate = zlib.decompressobj()
    try:
        decoded = inflate.decompress(compressed, height * stride + 1)
    except zlib.error as exc:
        raise ValueError("Could not decode PNG scanlines.") from exc
    if (len(decoded) != height * stride or not inflate.eof or inflate.unused_data
            or any(value > 4 for value in decoded[::stride])):
        raise ValueError("PNG scanlines disagree with the image header.")
    return raw, {
        "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw),
        "shape": [height, width, 3] if channel == "rgb" else [height, width],
        "dtype": "uint8" if channel == "rgb" else "uint16",
    }, decoded


def _depth_count(scanlines, width, u, v):
    """Undo PNG filters for the prefix ending at the annotated 16-bit sample.

    Only the first ``u + 1`` samples of rows 0 to ``v`` are reconstructed (Sub, Up, Average and
    Paeth with two bytes per pixel). Returns the big-endian raw depth count at ``(u, v)``.
    """
    stride = 1 + 2 * width
    prefix = (u + 1) * 2
    previous = bytearray(prefix)
    for row in range(v + 1):
        offset = row * stride
        method = scanlines[offset]
        current = bytearray(scanlines[offset + 1:offset + 1 + prefix])
        if method:
            for i, byte in enumerate(current):
                left = current[i-2] if i >= 2 else 0
                up = previous[i]
                if method == 1:
                    predicted = left
                elif method == 2:
                    predicted = up
                elif method == 3:
                    predicted = (left + up) // 2
                else:
                    diagonal = previous[i-2] if i >= 2 else 0
                    p = left + up - diagonal
                    # min keeps the first of equal candidates, matching the PNG Paeth tie order.
                    predicted = min((left, up, diagonal), key=lambda x: abs(p - x))
                current[i] = (byte + predicted) & 255
        previous = current
    return int.from_bytes(previous[-2:], "big")


def _matrix(value, dim):
    """Return a ``dim`` x ``dim`` nested list of finite floats; raises ValueError otherwise."""
    if (not isinstance(value, list) or len(value) != dim or
            any(not isinstance(row, list) or len(row) != dim or
                any(type(n) not in (int, float) or not -1e12 <= n <= 1e12 for n in row) for row in value)):
        raise ValueError(f"Expected a finite {dim} by {dim} matrix.")
    return [[float(n) for n in row] for row in value]


def validated_capture(body, limits):
    """Validate one posted capture and return ``(capture record, raw PNG bytes by channel)``.

    Required fields: ``device_id``, ``captured_at`` (ISO 8601 with a time zone, stored in UTC),
    ``origin`` ("measured" or "simulated"), ``intrinsics`` (a 3x3 pinhole matrix in RGB pixels whose
    principal point lies in the image) and ``rgb_png``. Optional fields:

    - ``camera_serial``;
    - ``depth_png`` with ``depth_unit_m`` (meters per raw count, at most 1), aligned to the RGB image;
    - ``base_from_color`` (a rigid 4x4 transform, meters) together with ``robot_device_id`` and
      ``calibration_id``;
    - ``base_registration`` for a measured, calibrated capture (see
      ``base_registration.registration_checks``);
    - ``target_pixel`` ``[u, v]``, which needs depth and extrinsics and is back-projected to
      ``target_color_xyz_m`` in the color optical frame.

    ``limits`` is the World profile's ``limits`` section. Raises ValueError for any invalid field.
    """
    required = {"device_id", "captured_at", "origin", "intrinsics", "rgb_png"}
    optional = {"base_registration", "camera_serial", "depth_png", "depth_unit_m", "base_from_color", "robot_device_id", "calibration_id", "target_pixel"}
    if not isinstance(body, dict) or not required <= body.keys() <= required | optional:
        raise ValueError("A capture requires device ID, capture time, origin, intrinsics and an RGB PNG.")
    if body["origin"] not in ("measured", "simulated"):
        raise ValueError("Declare whether the input observation was measured or simulated.")
    try:
        captured = datetime.fromisoformat(text_value(body["captured_at"], 64, "capture time").replace("Z", "+00:00"))
    except (ValueError, OverflowError) as exc:
        raise ValueError("Use an ISO 8601 capture time with a time zone.") from exc
    if captured.tzinfo is None:
        raise ValueError("A capture time requires a time zone.")
    raw, rgb, _ = decode_png(body["rgb_png"], "rgb", limits)
    pixels = {"rgb": raw}
    height, width, _ = rgb["shape"]
    k = _matrix(body["intrinsics"], 3)
    if not (k[0][0] > 0 and k[1][1] > 0 and 0 <= k[0][2] < width and 0 <= k[1][2] < height
            and k[1][0] == 0 and k[2] == [0, 0, 1]):
        raise ValueError("Camera intrinsics disagree with the RGB image and optical pinhole frame.")
    capture = {
        "device_id": text_value(body["device_id"], 128, "camera instance"), "origin": body["origin"],
        "captured_at": captured.astimezone(timezone.utc).isoformat(), "intrinsics": k, "rgb": rgb,
        "geometry_source": "operator_registered_scene", "origin_source": "operator_declared",
    }
    if ("depth_png" in body) != ("depth_unit_m" in body):
        raise ValueError("Provide both aligned depth and its meters per raw count.")
    if "camera_serial" in body:
        capture["camera_serial"] = text_value(body["camera_serial"], 128, "capture camera serial")
    if "depth_png" in body:
        depth_raw, depth, scanlines = decode_png(body["depth_png"], "depth", limits)
        units = body["depth_unit_m"]
        if (depth["shape"] != [height, width] or type(units) not in (float, int) or not 0 < units <= 1
                or len(depth_raw) + len(raw) > limits["max_capture_bytes"]):
            raise ValueError("Depth must be aligned to RGB with valid scale and within the capture byte limit.")
        capture.update(depth=depth, depth_unit_m=units, depth_frame="color_optical")
        pixels["depth"] = depth_raw
    calibration = {"base_from_color", "robot_device_id", "calibration_id"}
    if calibration & body.keys():
        if not calibration <= body.keys():
            raise ValueError("Bind camera extrinsics to a robot instance and calibration identifier.")
        t = rigid_transform(_matrix(body["base_from_color"], 4))
        capture.update(base_from_color=t, robot_device_id=text_value(body["robot_device_id"], 128, "robot instance"),
                       calibration_id=text_value(body["calibration_id"], 128, "calibration identifier"),
                       calibration_source="operator_supplied")
    if "base_registration" in body:
        if body["origin"] != "measured" or "base_from_color" not in capture:
            raise ValueError("A firmware-to-asset registration requires a measured, calibrated capture.")
        registration = body["base_registration"]
        checks = registration_checks(registration, capture["robot_device_id"], limits["base_registration"])
        capture.update(base_registration=registration, base_registration_checks=checks)
    if "target_pixel" in body:
        point = body["target_pixel"]
        if ("depth" not in capture or "base_from_color" not in capture or not isinstance(point, list)
                or len(point) != 2 or any(type(x) is not int for x in point)
                or not 0 <= point[0] < width or not 0 <= point[1] < height):
            raise ValueError("A target surface pixel requires aligned depth, extrinsics and in-bounds [u,v].")
        u, v = point
        # Raw depth count 0 means no measurement at that pixel.
        count = _depth_count(scanlines, width, u, v)
        if count == 0:
            raise ValueError("No valid depth at the annotated target pixel.")
        # Invert the pinhole projection, including the skew term k[0][1].
        z = count * capture["depth_unit_m"]
        y = (v - k[1][2]) * z / k[1][1]
        x = ((u - k[0][2]) * z - k[0][1] * y) / k[0][0]
        capture.update(target_pixel=point, target_color_xyz_m=[x, y, z])
    return capture, pixels
