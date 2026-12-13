"""THE EYES • Firestore geography replacement for Google Cloud Shell."""
import argparse
from collections import Counter
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import time
import zipfile

from directory import read_source, build, label, LABELS, DIGEST, COUNTS
from firestore_api import PROJECT, TABLES, Firestore, encode

HOME = Path.home() / "eyes-firestore"
SCHEMA = """
CREATE TABLE original(lv INTEGER,id TEXT,body TEXT,version TEXT,PRIMARY KEY(lv,id));
CREATE TABLE target(lv INTEGER,id TEXT,body TEXT,code TEXT UNIQUE,PRIMARY KEY(lv,id));
CREATE TABLE live(lv INTEGER,id TEXT,body TEXT,version TEXT,PRIMARY KEY(lv,id));
CREATE TABLE receipt(lv INTEGER,id TEXT,version TEXT,PRIMARY KEY(lv,id));
CREATE TABLE metadata(project TEXT,source TEXT);
CREATE VIEW plan AS
 SELECT o.lv,o.id,o.body AS old,t.body AS new,o.version FROM original o
 LEFT JOIN target t USING(lv,id)
 UNION ALL
 SELECT t.lv,t.id,NULL,t.body,NULL FROM target t
 LEFT JOIN original o USING(lv,id) WHERE o.id IS NULL;
"""


def snapshot(db, api, dest):
    if dest not in ("original", "live"):
        raise ValueError("Unexpected snapshot type.")
    db.execute("DELETE FROM " + dest)
    for level, table in enumerate(TABLES):
        count = 0
        for doc, fields, version in api.rows(table):
            if not version:
                raise ValueError("Missing document version.")
            db.execute("INSERT INTO " + dest + " VALUES(?,?,?,?)",
                       (level, doc, encode(fields), version))
            count += 1
            if count % 25000 == 0:
                print(f"  {table}  {count:,} …", flush=True)
        print(f"  {table}  {count:,}", flush=True)
        db.commit()


def file_hash(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def protect_backup(db, folder):
    archive = folder / "backup.zip"
    with zipfile.ZipFile(archive, "x", zipfile.ZIP_DEFLATED) as z:
        with z.open("geography.jsonl", "w") as out:
            for row in db.execute("SELECT lv,id,body,version FROM original ORDER BY lv,id"):
                out.write((encode(row) + "\n").encode())
    with zipfile.ZipFile(archive) as z:
        if z.testzip() is not None:
            raise ValueError("Backup integrity check failed.")
    (folder / "backup.sha256").write_text(file_hash(archive))
    verify_backup(db, folder)


def verify_backup(db, folder):
    archive = folder / "backup.zip"
    if file_hash(archive) != (folder / "backup.sha256").read_text():
        raise ValueError("The backup checksum does not match.")
    rows = iter(db.execute("SELECT lv,id,body,version FROM original ORDER BY lv,id"))
    with zipfile.ZipFile(archive) as z, z.open("geography.jsonl") as stream:
        for line in stream:
            if tuple(json.loads(line)) != next(rows, None):
                raise ValueError("The backup differs from the plan.")
        if next(rows, None) is not None:
            raise ValueError("The backup is incomplete.")


def report(db, folder):
    counts = Counter()
    with (folder / "changes.jsonl").open("w") as out:
        for level, doc, old, new in db.execute("SELECT lv,id,old,new FROM plan"):
            op = "keep" if old == new else "create" if old is None else "remove" if new is None else "update"
            counts[level, op] += 1
            if op != "keep":
                out.write(encode({"collection":TABLES[level], "id":doc, "operation":op,
                    "oldName":label(json.loads(old), level) if old else None,
                    "newName":label(json.loads(new), level) if new else None,
                    "inecCode":json.loads(new)["inecCode"]["stringValue"] if new else None}) + "\n")
    print("\nCollection                   Create    Update    Remove      Keep")
    for level, table in enumerate(TABLES):
        print(f"{table:25}" + "".join(f"{counts[level, op]:10,}" for op in ("create","update","remove","keep")))
    print("Review changes.jsonl in", folder)


def reconcile(db, restore):
    # Each document must match its snapshot or its planned replacement. Never
    # overwrite a later edit to resolve a failed or ambiguous batch.
    unexpected = db.execute("""SELECT l.id FROM live l LEFT JOIN plan p USING(lv,id)
                               WHERE p.id IS NULL LIMIT 1""").fetchone()
    if unexpected:
        raise RuntimeError("New unplanned document. Review " + unexpected[0])
    db.execute("DROP TABLE IF EXISTS temp.todo")
    db.execute("CREATE TEMP TABLE todo(lv INTEGER,id TEXT,body TEXT,version TEXT)")
    rows = db.execute("""SELECT p.lv,p.id,p.old,p.new,p.version,l.body,l.version,r.version,r.id
                         FROM plan p LEFT JOIN live l USING(lv,id)
                         LEFT JOIN receipt r USING(lv,id)""")
    count = 0
    for level, doc, old, new, before, current, version, recorded, receipt in rows:
        if current != old and current != new:
            raise RuntimeError(f"Concurrent edit at {TABLES[level]}/{doc}. Review before continuing.")
        desired = old if restore else new
        if current == desired:
            continue
        if receipt and version != recorded:
            raise RuntimeError("Document changed after the last confirmed write. Review " + doc)
        if not receipt and current == old and version != before:
            raise RuntimeError("Source version changed. Review " + doc)
        db.execute("INSERT INTO todo VALUES(?,?,?,?)", (level, doc, desired, version))
        count += 1
    db.commit()
    return count


def strings(data):
    if isinstance(data, dict):
        for key, value in data.items():
            if key in ("stringValue", "referenceValue"):
                yield value.strip()
            else:
                yield from strings(value)
    elif isinstance(data, list):
        for child in data:
            yield from strings(child)


def check_links(db, api, folder):
    removed = {doc for doc, in db.execute("SELECT id FROM todo WHERE body IS NULL")}
    if not removed:
        return
    # Examine only geography fields. Never export identities, media or profiles.
    keys = [level + suffix for level in LABELS for suffix in ("Code", "Id")]
    keys += ["parentCode", "parentId", "puId", "puCode", "lgaCodes", "wardCodes",
             "pollingUnitCodes", "stateCodes", "assignedStateCode", "assignedLgaCode",
             "assignedWardCode", "assignedPollingUnitCode", "geography", "assignedScope",
             "scope", "location", "assignment", "state", "lga", "ward", "pollingUnit",
             "lgas", "wards", "pollingUnits", "lgaIds", "wardIds", "pollingUnitIds"]
    hits = Counter()
    print("Checking location references before removing records …", flush=True)
    for table in sorted(set(api.collections()) - set(TABLES)):
        for doc, fields, _ in api.rows(table, keys):
            for raw in set(strings(fields)) | {doc}:
                key = raw.rsplit("/", 1)[-1]
                if key in removed:
                    hits[table, key] += 1
    with (folder / "references.jsonl").open("w") as out:
        for (table, key), count in sorted(hits.items()):
            out.write(encode({"collection":table, "locationId":key, "matches":count}) + "\n")
    if hits:
        raise RuntimeError("Locations marked for removal are still referenced. Review references.jsonl "
                           "and changes.jsonl in " + str(folder) + ". No batch was started in this run.")


def send(db, api, total):
    done = 0
    pending = []
    size = 0
    def flush():
        nonlocal done
        if not pending:
            return
        started = time.monotonic()
        versions = api.commit(pending)
        if len(versions) != len(pending):
            raise RuntimeError("Missing write receipt.")
        for (level, doc, body, _), version in zip(pending, versions):
            if body is not None and not version:
                raise RuntimeError("Missing update time.")
            db.execute("INSERT OR REPLACE INTO receipt VALUES (?,?,?)",
                       (level, doc, version if body is not None else None))
        db.commit()
        done += len(pending)
        if done % 2000 == 0 or done == total:
            print(f"Confirmed {done:,} of {total:,} changes", flush=True)
        time.sleep(max(0, len(pending) / 350 - (time.monotonic() - started)))
        pending.clear()

    # Upsert parents first. Remove superseded records only after all upserts,
    # starting with polling units. Every batch uses document preconditions.
    for row in db.execute("""SELECT lv,id,body,version FROM todo
                         ORDER BY body IS NULL, CASE WHEN body IS NULL THEN -lv ELSE lv END, id"""):
        row_bytes = len((row[2] or "").encode()) + 4096
        if pending and (len(pending) >= 200 or size + row_bytes > 6000000):
            flush()
            size = 0
        pending.append(row)
        size += row_bytes
    flush()


def verify(db, api, restore):
    print("Reading back all four collections …", flush=True)
    snapshot(db, api, "live")
    if reconcile(db, restore):
        raise RuntimeError("The live directory differs from the requested result. Check the saved plan.")
    print("RESTORED AND VERIFIED" if restore else "REPLACED AND VERIFIED", PROJECT, flush=True)


def migrate(args, source, api):
    active = HOME / "latest"
    if args.resume or args.restore:
        folder = HOME / active.read_text().strip()
        if not (folder / "plan.sqlite").is_file():
            raise RuntimeError("Saved plan is missing.")
        db = sqlite3.connect(folder / "plan.sqlite")
        if db.execute("SELECT * FROM metadata").fetchone() != (PROJECT, DIGEST):
            raise RuntimeError("Wrong saved project or dataset.")
        if db.execute("PRAGMA integrity_check").fetchone() != ("ok",):
            raise RuntimeError("Saved plan failed integrity check.")
        verify_backup(db, folder)
        print("Using", folder)
        print("The saved plan below describes the original import, before any recovery.")
        report(db, folder)
        snapshot(db, api, "live")
    else:
        if active.exists():
            recent = HOME / active.read_text().strip()
            if (recent / "in-progress").exists():
                raise RuntimeError("An unfinished replacement exists. Use --resume or --restore.")
        folder = HOME / datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
        folder.mkdir()
        print("Backup and plan folder", folder, flush=True)
        db = sqlite3.connect(folder / "plan.sqlite")
        db.executescript(SCHEMA)
        db.execute("INSERT INTO metadata VALUES(?,?)", (PROJECT, DIGEST))
        snapshot(db, api, "original")
        protect_backup(db, folder)
        print("Geography backup verified. Matching document IDs …", flush=True)
        manual = json.loads(args.mapping.read_text()) if args.mapping else {}
        if not isinstance(manual, dict) or any(k.count("/") > 3 or not isinstance(v, str) for k,v in manual.items()):
            raise ValueError("The mapping must pair codes with existing document IDs.")
        build(db, source, manual)
        db.execute("INSERT INTO live SELECT * FROM original")
        db.commit()
        report(db, folder)
    total = reconcile(db, args.restore)
    if not total:
        print("All documents already match the requested directory.")
        (folder / "in-progress").unlink(missing_ok=True)
        return
    print(f"{total:,} proposed document changes. Read and write charges may apply.", flush=True)
    check_links(db, api, folder)
    if args.preview:
        print("PREVIEW ONLY. No Firestore writes.")
        return
    action = "RESTORE" if args.restore else "APPLY"
    confirm = action + " " + PROJECT
    print("Keep registration, reporting and geography edits paused until verification finishes.")
    removing = db.execute("SELECT count(*) FROM todo WHERE body IS NULL").fetchone()[0]
    print(f"This run will write {total-removing:,} documents and remove {removing:,}.")
    print("Check the removal list, any custom references and the backup before confirming.")
    if input("Type " + confirm + " to proceed, or press Enter to stop. ").strip() != confirm:
        print("Stopped before writing any batches.")
        return
    verify_backup(db, folder)
    (folder / "in-progress").write_text(action)
    pointer = HOME / "latest.tmp"
    pointer.write_text(folder.name)
    pointer.replace(active)
    send(db, api, total)
    verify(db, api, args.restore)
    (folder / "in-progress").unlink()
    db.close()


def main():
    if sys.argv[1:2] == ["--registration"]:
        import registration_setup
        del sys.argv[1]
        if sys.argv[1:] not in ([], ["--check"]):
            raise ValueError("Use --registration or --registration --check.")
        return registration_setup.main()
    parser = argparse.ArgumentParser(description="THE EYES | election-8e790 geography migration")
    modes = parser.add_mutually_exclusive_group()
    for arg in ("preview","validate","resume","restore"):
        modes.add_argument("--" + arg, action="store_true")
    parser.add_argument("--mapping", type=Path)
    args = parser.parse_args()
    if args.mapping and (args.resume or args.restore):
        parser.error("Use a mapping only when starting a new plan.")
    source = read_source(sys.argv[0])
    print("THE EYES  •  Firestore  • ", PROJECT, " / (default)")
    for name, count in zip(TABLES, COUNTS):
        print(f"{name:26} {count:8,}")
    if args.validate:
        print("Directory integrity verified locally. No network requests.")
        return
    if not shutil.which("gcloud"):
        raise RuntimeError("Open Google Cloud Shell and run python3 ~/eyes-firestore.zip there.")
    os.umask(0o077)
    HOME.mkdir(exist_ok=True)
    with (HOME / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        print("Reading Firestore. Reads may incur charges. Keep this session open.")
        migrate(args, source, Firestore())


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (KeyboardInterrupt, Exception) as error:
        print("\nSTOPPED.", str(error) or type(error).__name__, file=sys.stderr)
        print("Keep the backup folder. If a batch started, use --resume or --restore.", file=sys.stderr)
        sys.exit(1)
