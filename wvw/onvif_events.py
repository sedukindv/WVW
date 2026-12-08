"""ONVIF PullPoint collection using the device's advertised event service."""
import time
from datetime import timedelta

from hub.devices import connect_onvif, field


def notification(item):
    topic = field(item, "Topic", {})
    topic = str(field(topic, "_value_1", ""))[:300]
    message = field(field(item, "Message", {}), "_value_1")
    if message is None or not hasattr(message, "iter"):
        return None
    values = {}
    for element in message.iter():
        if str(element.tag).rsplit("}", 1)[-1] == "SimpleItem":
            name = element.get("Name", "")
            if name:
                values[name[:80]] = str(element.get("Value", ""))[:300]
    if not topic:
        return None
    return topic, values


def accept(service, device, item):
    parsed = notification(item)
    if not parsed:
        return
    topic, values = parsed
    states = [value.lower() for key, value in values.items() if key in {"IsMotion", "State", "LogicalState"}]
    if states and all(value in {"false", "0", "inactive", "off"} for value in states):
        return
    children = [camera for camera in service.runtime.store.get_devices() if camera.get("recorder_id") == device["id"]]
    source = next((values[key] for key in ("VideoSourceConfigurationToken", "VideoSourceToken", "Source") if key in values), None)
    matches = [camera for camera in children if source and source in {camera.get("source_token"), camera.get("profile_token"), camera.get("source_key", "").removeprefix("onvif:")}]
    camera = matches[0] if len(matches) == 1 else children[0] if len(children) == 1 else None
    # Ambiguous multi-channel events cannot be attributed to a user's camera.
    if camera is None or camera.get("is_hidden") or not camera.get("enabled", True) or not camera.get("events_enabled", True):
        return
    kind = "motion" if "motion" in topic.lower() else "alarm"
    service.ingest(device["id"], camera["id"], kind, "warning", topic, {"topic": topic, "values": values})


def listen(service, device, entry):
    connection = connect_onvif(service.runtime, {**device["connection"], "id": device["id"], "name": device["name"]})
    manager = None
    renewed = 0
    try:
        pull = connection.create_pullpoint_service()
        manager = pull.zeep_client.create_service(
            "{http://www.onvif.org/ver10/events/wsdl}SubscriptionManagerBinding", pull.xaddr)
        while not service.stop_event.is_set() and not entry["stop"].is_set():
            if time.monotonic() >= renewed:
                manager.Renew(TerminationTime="PT60S")
                renewed = time.monotonic() + 30
            response = pull.PullMessages({"Timeout": timedelta(seconds=2), "MessageLimit": 100})
            service.source_states[device["id"]] = "listening"
            for item in field(response, "NotificationMessage", []) or []:
                accept(service, device, item)
    finally:
        try:
            if manager:
                manager.Unsubscribe()
        except Exception:
            pass
        if connection.transport and connection.transport.session:
            connection.transport.session.close()
