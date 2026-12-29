"""Independent checks for the public site and the local media release."""
from http.client import HTTPException, HTTPSConnection
import json
import subprocess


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


def main():
    media = subprocess.run(["/usr/bin/sha256sum", "--check", "--strict", "media.sha256"])
    healthy = site_ok()
    if not healthy:
        print("Public website health check failed")
    return 0 if healthy and media.returncode == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
