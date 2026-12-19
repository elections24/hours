"""Build a deterministic replacement plan from the supplied registration file."""
from collections import defaultdict, Counter
from hashlib import sha256
import json
import re
import unicodedata
from zipfile import ZipFile

from firestore_api import TABLES, encode

PAGE = "polling-unit-registration.html"
DIGEST = "eb206e8b5000da60f076d714c7a0e587de32b585bc5661876947bd27098333ea"
COUNTS = (37, 774, 8809, 176846)
LABELS = ("state", "lga", "ward", "pollingUnit")
LEVELS = ("state", "lga", "ward", "polling_unit")
WIDTHS = (2, 2, 2, 3)
CODE = re.compile(r"(?<![0-9/])([0-9]{2}/[0-9]{2}/[0-9]{2}/[0-9]{3})(?![0-9/])")


def read_source(filename):
    with ZipFile(filename) as archive:
        page = archive.read(PAGE)
    if sha256(page).hexdigest() != DIGEST:
        raise ValueError("The registration page has changed. Use the original migration ZIP.")
    data = [json.loads(block) for block in re.findall(
        r'<script type="application/json" id="geo-[^"]+">(.+?)</script>', page.decode())]
    levels = [{} for _ in TABLES]

    def add(i, prefix, code, name):
        if not re.fullmatch("[0-9]{" + str(WIDTHS[i]) + "}", code) or not name.strip():
            raise ValueError(f"Invalid location at {prefix}.")
        key = prefix + "/" + code if prefix else code
        if key in levels[i]:
            raise ValueError("Duplicate directory code " + key)
        levels[i][key] = name.strip()
        return key

    for state in data:
        s = add(0, "", state["code"], state["name"])
        for lga in state["lgas"]:
            l = add(1, s, lga["code"], lga["name"])
            for ward in lga["wards"]:
                w = add(2, l, ward["id"], ward["name"])
                for code, name in ward["units"]:
                    add(3, w, code, name)
    if tuple(map(len, levels)) != COUNTS:
        raise ValueError("Incomplete directory.")
    for i in range(1, 4):
        if {key.rsplit("/", 1)[0] for key in levels[i]} != levels[i-1].keys():
            raise ValueError("Missing or empty parent in directory.")
    return levels


def value(fields, key):
    return fields.get(key, {}).get("stringValue", "").strip()


def label(fields, level):
    return value(fields, "name") or value(fields, LABELS[level] + "Name") or value(fields, "label")


def normal(name, level):
    name = unicodedata.normalize("NFKC", name).casefold().strip()
    if level == 0:
        name = re.sub(r"\s+state$", "", name)
        compact = re.sub(r"[^a-z]", "", name)
        if compact in ("fct", "fctabuja", "abujafct", "abuja", "federalcapitalterritory",
                       "federalcapitalterritoryfct", "federalcapitalterritoryabuja"):
            return "fct"
    elif level == 1:
        name = re.sub(r"\s+(lga|local government area)$", "", name)
    elif level == 2:
        name = re.sub(r"\s+ward$", "", name)
    return " ".join(re.findall(r"[^\W_]+", name))


def make_fields(source, ids, level, code, name, previous):
    fields = previous.copy()
    values = {"level": LEVELS[level], "name": name, "inecCode": code}
    # The registration service uses a full unit code to distinguish repeated names.
    # Existing document IDs continue to be the keys used by the dashboards.
    if level == 3:
        values["code"] = code
        if "code" in fields and value(fields, "code") != code:
            fields.setdefault("legacyCode", fields["code"])
    elif "code" not in fields:
        values["code"] = code.split("/")[-1].zfill(3)
    chunks = code.split("/")
    for i in range(level):
        ancestor = "/".join(chunks[:i+1])
        values[LABELS[i] + "Code"] = ids[ancestor]
        values[LABELS[i] + "Name"] = source[i][ancestor]
    if level:
        values["parentCode"] = ids[code.rsplit("/", 1)[0]]
    if LABELS[level] + "Name" in fields:
        values[LABELS[level] + "Name"] = name
    for key, text in values.items():
        fields[key] = {"stringValue": text}
    return encode(fields)


def build(db, source, manual):
    ids = {}
    used = set()
    for level, places in enumerate(source):
        by_code = defaultdict(list)
        by_name = defaultdict(list)
        legacy = set()
        for doc, body in db.execute("SELECT id,body FROM original WHERE lv=?", (level,)):
            legacy.add(doc)
            fields = json.loads(body)
            parent = ""
            if level:
                parent = value(fields, LABELS[level-1] + "Code") or value(fields, "parentCode")
                if not parent or value(fields, "parentCode") not in ("", parent):
                    continue
            name = label(fields, level)
            official = value(fields, "inecCode")
            if level == 3 and not official:
                found = CODE.search(value(fields, "code")) or CODE.search(name)
                if found:
                    official = found[1]
            if official:
                by_code[parent, official].append(doc)
            elif normal(name, level):
                by_name[parent, normal(name, level)].append(doc)

        names = Counter((code.rpartition("/")[0], normal(name, level)) for code, name in places.items())
        mapped = {d for c, d in manual.items() if c in places}
        for code, name in places.items():
            parent_path = code.rpartition("/")[0]
            parent = ids.get(parent_path, "")
            matches = by_code.get((parent, code), [])
            key = normal(name, level)
            if not matches and names[parent_path, key] == 1:
                matches = by_name.get((parent, key), [])
            if code in manual:
                doc = manual[code]
                if doc not in legacy:
                    raise ValueError("Unknown manual document ID for " + code)
            elif len(matches) == 1 and matches[0] not in mapped:
                doc = matches[0]
            else:
                doc = "EYES_" + LEVELS[level].upper() + "_" + code.replace("/", "_")
                if doc in legacy:
                    raise ValueError("Existing ID collision at " + code + ". Review this document first.")
            if (level, doc) in used:
                raise ValueError("Two locations would share document " + doc)
            used.add((level, doc))
            if level < 3:
                ids[code] = doc
            previous = {}
            if doc in legacy:
                previous = json.loads(db.execute("SELECT body FROM original WHERE lv=? AND id=?",
                                                 (level, doc)).fetchone()[0])
                if previous.get("active", {}).get("booleanValue") is False or value(previous, "status").lower() in ("disabled", "inactive"):
                    raise ValueError(f"Disabled location {doc} matches {code}. Review its status before importing.")
                for i in range(level):
                    prefix = "/".join(code.split("/")[:i+1])
                    actual = value(previous, LABELS[i] + "Code")
                    if actual and actual != ids[prefix]:
                        raise ValueError("Conflicting parent for " + doc + ". Review the assignment first.")
                if level and value(previous, "parentCode") not in ("", parent):
                    raise ValueError("Conflicting parentCode for " + doc)
            fields = make_fields(source, ids, level, code, name, previous)
            db.execute("INSERT INTO target VALUES (?,?,?,?)", (level, doc, fields, code))
        db.commit()
    if any(code not in source[code.count("/")] for code in manual):
        raise ValueError("Unknown manual location code.")
