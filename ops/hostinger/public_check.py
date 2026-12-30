"""Independent checks for the public site and the local media release."""
from http.client import HTTPException, HTTPSConnection
import json
import subprocess
import os
from pathlib import Path
import uuid


def site_ok():
    # A redirect is a failed health check. Never request the redirect target.
    conn = HTTPSConnection("flyraudah.com.ng", timeout=12)
    try:
        conn.request("GET", "/api/healthz", headers={
            "User-Agent": "FlyRaudah-Health/1.0", "Accept": "application/json"
        })
        response = conn.getresponse()
        if response.status != 200:
            return False
        body = response.read(1025)
        if len(body) > 1024:
            return False
        data = json.loads(body)
        return isinstance(data, dict) and data.get("status") == "ok"
    except (OSError, HTTPException, ValueError):
        return False
    finally:
        conn.close()


def notify(config, event, event_id):
    # Never include a response body, customer information or host credentials.
    conn = HTTPSConnection("api.resend.com", timeout=8)
    try:
        body = json.dumps({
            "from": config["from"], "to": [config["to"]],
            "subject": "FlyRaudah public monitor - " + event,
            "text": "Health and media check: " + event +
                    ". Check the VPS timer, media hashes and Railway deployment before taking action.",
        })
        conn.request("POST", "/emails", body=body, headers={
            "Authorization": "Bearer " + config["key"], "Content-Type": "application/json",
            "Idempotency-Key": "flyraudah-ops/" + event_id,
        })
        response = conn.getresponse()
        if response.status not in (200, 201, 202):
            return False
        result = json.loads(response.read(4096))
        return isinstance(result, dict) and bool(result.get("id"))
    finally:
        conn.close()


def transition(config, state_file, healthy):
    # A lost acknowledgement retries with the same id. Only alert on change.
    state = json.loads(state_file.read_text()) if state_file.exists() else {"healthy": True}
    def save():
        tmp = state_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(state))
        tmp.replace(state_file)
    if "pending" not in state and healthy != state["healthy"]:
        state.update(pending=healthy, key=uuid.uuid4().hex)
        save()
    if "pending" in state:
        event = "recovered" if state["pending"] else "check failed"
        if not notify(config, event, state["key"]):
            return False
        state = {"healthy": state["pending"]}
        save()
        if healthy != state["healthy"]:
            return transition(config, state_file, healthy)
    return True


def main():
    media = subprocess.run(["/usr/bin/sha256sum", "--check", "--strict", "media.sha256"])
    healthy = site_ok()
    if not healthy:
        print("Public website health check failed")
    passed = healthy and media.returncode == 0
    if os.environ.get("FLYRAUDAH_ALERTS") == "on":
        try:
            config = json.loads((Path(os.environ["CREDENTIALS_DIRECTORY"]) / "alerts.json").read_text())
            state_file = Path(os.environ["STATE_DIRECTORY"]) / "public-check.json"
            if not transition(config, state_file, passed):
                print("Monitor alert not acknowledged")
                return 1
        except (OSError, HTTPException, KeyError, TypeError, ValueError):
            print("Monitor alert unavailable")
            return 1
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
