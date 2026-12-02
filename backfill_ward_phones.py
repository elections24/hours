"""Copy registered callback numbers onto previously submitted ward requests."""
import argparse
from collections import Counter
import re

PHONE = re.compile(r" *[+]?[ ().-]*[0-9](?:[ ().-]*[0-9]){6,14}[ ().-]*")


def valid_phone(value):
    return isinstance(value, str) and len(value) <= 64 and PHONE.fullmatch(value) is not None


def process_request(db, request, apply_changes):
    record = request.to_dict()
    if valid_phone(record.get("senderPhone")):
        return "Already attached"
    uid = record.get("agentUid")
    if not isinstance(uid, str) or not uid.strip() or "/" in uid:
        return "Missing sender ID"
    profile = db.collection("users").document(uid).get(field_paths=["phone"])
    phone = (profile.to_dict() or {}).get("phone")
    if not valid_phone(phone):
        return "Missing or invalid registered phone"
    if not apply_changes:
        return "Ready to update"
    request.reference.update({"senderPhone": phone},
                             option=db.write_option(last_update_time=request.update_time))
    return "Updated"


def main():
    from google.cloud import firestore
    from google.api_core.exceptions import FailedPrecondition, NotFound

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True)
    parser.add_argument("--apply", action="store_true", help="Save the changes (default is preview).")
    args = parser.parse_args()
    db = firestore.Client(project=args.project)
    query = db.collection("wardBackupRequests").order_by("__name__").limit(200)
    totals = Counter()
    cursor = None
    while True:
        batch = (query.start_after(cursor) if cursor is not None else query).get()
        if not batch:
            break
        for request in batch:
            try:
                outcome = process_request(db, request, args.apply)
            except (FailedPrecondition, NotFound):
                outcome = "Changed during update; rerun to recheck"
            totals[outcome] += 1
        cursor = batch[-1]
    print("Project", args.project, "|", "Applied" if args.apply else "Preview")
    print("Requests checked:", sum(totals.values()))
    for outcome, count in sorted(totals.items()):
        print(outcome, count)


if __name__ == "__main__":
    main()
