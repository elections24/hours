"""Firestore REST transport. Uses the signed-in Cloud Shell user."""
import http.client
import json
import socket
import subprocess
import time
from urllib.parse import quote, urlencode

PROJECT = "election-8e790"
ROOT = f"projects/{PROJECT}/databases/(default)/documents"
TABLES = ("geographyStates", "geographyLGAs", "geographyWards", "geographyPollingUnits")


def encode(item):
    return json.dumps(item, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


class Firestore:
    def __init__(self):
        self.connection = None
        self.expires = 0

    def request(self, suffix, data=None, *, commit=False):
        # An interrupted commit has an unknown outcome. Reconcile the database
        # against the saved plan on resume instead of replaying it blindly.
        body = encode(data).encode() if data is not None else None
        for attempt in range(5):
            if time.monotonic() >= self.expires:
                self.token = subprocess.check_output(
                    ["gcloud", "auth", "print-access-token", "--project", PROJECT], text=True
                ).strip()
                if not self.token:
                    raise RuntimeError("Authorise Cloud Shell with your project account.")
                self.expires = time.monotonic() + 1200
            if self.connection is None:
                self.connection = http.client.HTTPSConnection("firestore.googleapis.com", timeout=90)
            try:
                self.connection.request("POST" if body is not None else "GET",
                    "/v1/" + ROOT + suffix, body, {
                        "Authorization": "Bearer " + self.token,
                        "Content-Type": "application/json",
                        "x-goog-user-project": PROJECT,
                    })
                response = self.connection.getresponse()
                raw = response.read()
                if response.status == 200:
                    return json.loads(raw)
                if response.status == 401:
                    self.expires = 0
                if commit or response.status not in (401, 429, 500, 502, 503, 504) or attempt == 4:
                    detail = json.loads(raw).get("error", {}).get("message", "")
                    raise RuntimeError(f"Firestore HTTP {response.status} for {PROJECT}. {detail[:400]}")
            except (http.client.HTTPException, socket.timeout, OSError):
                self.connection.close()
                self.connection = None
                if commit or attempt == 4:
                    raise
            time.sleep(2 ** attempt)

    def collections(self):
        params = {"pageSize": 200}
        while True:
            page = self.request(":listCollectionIds", params)
            yield from page.get("collectionIds", [])
            if not page.get("nextPageToken"):
                break
            params["pageToken"] = page["nextPageToken"]

    def rows(self, table, fields=()):
        params = {"pageSize": 500}
        if fields:
            params["mask.fieldPaths"] = fields
        prefix = ROOT + "/" + table + "/"
        while True:
            response = self.request("/" + quote(table, safe="") + "?" + urlencode(params, doseq=True))
            for row in response.get("documents", []):
                if not row["name"].startswith(prefix):
                    raise RuntimeError("Unexpected Firestore document path.")
                doc = row["name"][len(prefix):]
                if not doc or "/" in doc:
                    raise RuntimeError("Invalid document ID.")
                yield doc, row.get("fields", {}), row["updateTime"]
            token = response.get("nextPageToken")
            if not token:
                break
            params["pageToken"] = token

    def commit(self, changes):
        writes = []
        for level, doc, fields, version in changes:
            if not 0 <= level < len(TABLES) or not doc or "/" in doc or doc in (".", ".."):
                raise ValueError("Invalid geography path.")
            name = ROOT + "/" + TABLES[level] + "/" + doc
            guard = {"updateTime": version} if version else {"exists": False}
            if fields is None:
                if not version:
                    raise RuntimeError("Missing deletion precondition.")
                writes.append({"delete": name, "currentDocument": guard})
            else:
                writes.append({"update": {"name": name, "fields": json.loads(fields)},
                               "currentDocument": guard})
        result = self.request(":commit", {"writes": writes}, commit=True)
        if len(result.get("writeResults", [])) != len(writes):
            raise RuntimeError("Unexpected commit receipt. Reconcile with --resume.")
        return [r.get("updateTime") for r in result["writeResults"]]
