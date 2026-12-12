"""One JSON event per line on stderr. The service manager owns rotation and retention."""
from contextvars import ContextVar
from datetime import datetime, timezone
import json
import logging
import traceback

request_id = ContextVar("request_id", default=None)
http_log = logging.getLogger("dozo.http")


class ServiceFormatter(logging.Formatter):
    def __init__(self, service):
        super().__init__()
        self.service = service

    def format(self, record):
        event = {
            "time": datetime.fromtimestamp(record.created, timezone.utc).isoformat(timespec="milliseconds"),
            "service": self.service, "level": record.levelname, "logger": record.name,
            "event": record.getMessage()[:512],
        }
        if identity := request_id.get():
            event["request_id"] = identity
        for field in ("method", "route", "status", "wait_ms", "handler_ms", "duration_ms", "outcome", "job_id"):
            if hasattr(record, field):
                event[field] = getattr(record, field)
        if record.exc_info and record.exc_info[0]:
            # Paths, source lines and exception text can include private data.
            event["error_type"] = record.exc_info[0].__name__
            event["frames"] = [
                f"{frame.f_globals.get('__name__', '?')}.{frame.f_code.co_name}:{line}"
                for frame, line in traceback.walk_tb(record.exc_info[2])
            ][-8:]
        return json.dumps(event, separators=(",", ":"))


def configure(service):
    """Called only by a process entry point, never when imported by a library or test."""
    stream = logging.StreamHandler()
    stream.setFormatter(ServiceFormatter(service))
    logging.basicConfig(handlers=[stream], level=logging.WARNING, force=True)
    http_log.setLevel(logging.INFO)
