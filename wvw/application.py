"""Composition root for the new operator workspace and the existing media drivers."""

import os

from hub.aurora_settings import get
from hub.core import create_app as create_services


def create_app(data_dir=None, config=None):
    options = {"AURORA_UI": True}
    options.update(config or {})
    return create_services(data_dir, options)


def run(app):
    from waitress import serve

    with app.app_context():
        network = get("network")
    host = os.getenv("HOST", network["bind"])
    port = int(os.getenv("PORT", str(network["port"])))
    if not 1 <= port <= 65535:
        raise ValueError("PORT must be between 1 and 65535")
    app.config.update(
        NETWORK_UI_MANAGED=not (os.getenv("HOST") or os.getenv("PORT")),
        WVW_ACTIVE_HOST=host,
        WVW_ACTIVE_PORT=port,
    )
    serve(app, host=host, port=port, threads=24, channel_timeout=300)
