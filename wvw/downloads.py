"""Bounded progress accounting around existing streamed archive responses."""
import re
import threading
import time

from flask import abort, g, jsonify, request

from hub.aurora_api import require


def register_downloads(app, runtime, bp):
    jobs = {}
    lock = threading.RLock()

    @app.before_request
    def begin():
        if request.path not in {"/api/download", "/api/local-archive/download"}:
            return
        identifier = request.args.get("export_id")
        if not identifier:
            return
        if not re.fullmatch(r"[a-f0-9]{32}", identifier):
            abort(400)
        user = require("archive_export")
        now = time.monotonic()
        with lock:
            for key in list(jobs):
                if now - jobs[key]["updated"] > 21600:
                    del jobs[key]
            if identifier in jobs:
                abort(409)
            if len(jobs) >= 512:
                abort(429)
            jobs[identifier] = {"owner": user["username"], "state": "preparing", "bytes": 0, "updated": now}
        g.wvw_export_id = identifier

    @app.after_request
    def observe(response):
        identifier = g.get("wvw_export_id")
        if not identifier:
            return response
        job = jobs[identifier]
        if response.status_code != 200:
            with lock:
                job.update(state="error", updated=time.monotonic())
            return response
        original = response.response
        def stream():
            completed = False
            try:
                for chunk in original:
                    with lock:
                        job.update(state="sending", bytes=job["bytes"] + len(chunk), updated=time.monotonic())
                    yield chunk
                completed = True
            finally:
                with lock:
                    job.update(state="completed" if completed else "error", updated=time.monotonic())
                close = getattr(original, "close", None)
                if close:
                    close()
        response.response = stream()
        response.direct_passthrough = False
        return response

    @bp.get("/downloads/<identifier>")
    def download_status(identifier):
        user = require("archive_export")
        with lock:
            job = jobs.get(identifier)
            if not job or job["owner"] != user["username"]:
                abort(404)
            return jsonify(state=job["state"], bytes=job["bytes"])
