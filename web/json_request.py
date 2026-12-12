"""Bounded JSON requests with unique keys and finite numeric literals."""

import json


def request_body(h, limit):
    if h.headers.get_content_type() != "application/json":
        raise ValueError("Send an application/json object.")
    length = int(h.headers.get("Content-Length", 0))
    if not 0 < length <= limit:
        raise ValueError("The request size is outside the allowed limit.")

    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("Duplicate JSON field.")
            result[key] = value
        return result

    def invalid(value):
        raise ValueError("Input numbers must be finite.")

    try:
        body = json.loads(h.rfile.read(length), object_pairs_hook=unique, parse_constant=invalid)
    except RecursionError:
        raise ValueError("The JSON request is nested too deeply.") from None
    if not isinstance(body, dict):
        raise ValueError("Supply a JSON object.")
    return body
