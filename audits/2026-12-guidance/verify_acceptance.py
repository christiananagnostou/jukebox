"""Check the historical census; optionally expand it to a CSV or check evidence in this checkout."""
import argparse
import csv
import hashlib
import io
import json
from collections import Counter
from pathlib import Path
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BASE = "https://github.com/christiananagnostou/jukebox/blob/10fa432073ad6dff15e71e0330897217045bd1bd/"
DISPOSITIONS = {"Tested", "Implementation evidence", "CI gate", "Retired", "Open product work",
                "Manual acceptance", "Design intent", "Benchmark"}


def archived_rows(archive, name):
    return list(csv.DictReader(io.StringIO(archive.read(name).decode())))


def expand_numbers(text):
    for part in text.split(","):
        endpoints = list(map(int, part.split("-")))
        if len(endpoints) not in (1, 2) or endpoints[-1] < endpoints[0]:
            raise ValueError(f"Invalid unit range {part}")
        yield from range(endpoints[0], endpoints[-1] + 1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--csv", type=Path, help="Write one row per original unit with its immutable source link.")
    parser.add_argument("--check-evidence", action="store_true", help="Check named paths and tests against this checkout.")
    args = parser.parse_args()
    census = HERE / "evidence.zip"
    frozen = json.loads((HERE / "scorecard.json").read_text())
    if hashlib.sha256(census.read_bytes()).hexdigest() != frozen["evidenceSHA256"]:
        raise ValueError("Source census differs from the frozen guidance audit")
    with ZipFile(census) as source:
        files = {row["id"]: row for row in archived_rows(source, "inventory/files.csv")}
        original = [r for r in archived_rows(source, "inventory/claims.csv") if r["scope"] == "historical acceptance criterion"]
    with ZipFile(HERE / "design-briefs.zip") as design:
        expected = {r["path"]: r["sha256"] for r in files.values() if r["path"] in {"DESIGN.md", "PRODUCT.md"}}
        actual = {name: hashlib.sha256(design.read(name)).hexdigest() for name in design.namelist()}
        if expected != actual or len(actual) != 2:
            raise ValueError("Archived design or product brief differs from the original inventory")

    decisions = {}
    contents = {}
    with (HERE / "regressions.csv").open(newline="") as file:
        table = list(csv.DictReader(file))
        new_tests = {row["new_test"] for row in table}
    if len(new_tests) != len(table) or any(not all(row.values()) for row in table):
        raise ValueError("Duplicate or incomplete regression record")
    cited_tests = set()
    with (HERE / "acceptance.csv").open(newline="") as file:
        for entry in csv.DictReader(file):
            status = entry["disposition"]
            if status not in DISPOSITIONS:
                raise ValueError(f"Unknown disposition {status}")
            anchors = entry["evidence"].split(" | ") if entry["evidence"] else []
            named = {item for item in anchors if "::" in item}
            cited_tests.update(named)
            entry["new_tests"] = " | ".join(sorted(named & new_tests))
            if named & new_tests:
                entry["test_provenance"] = "Existing and new" if named - new_tests else "New"
            else:
                entry["test_provenance"] = "Existing" if named else "No named test cited"
            if status in {"Tested", "Benchmark"} and (not anchors or any("::" not in a for a in anchors)):
                raise ValueError(f"Missing named executable evidence for {entry['historical_units']}")
            if args.check_evidence:
                for anchor in anchors:
                    path, _, title = anchor.partition("::")
                    if path not in contents:
                        contents[path] = (ROOT / path).read_text()
                    if title and title not in contents[path]:
                        raise ValueError(f"Missing evidence in this checkout: {anchor}")
            for number in expand_numbers(entry["historical_units"]):
                if number in decisions:
                    raise ValueError(f"Duplicate disposition for unit {number}")
                decisions[number] = entry
    if len(original) != 1612 or set(decisions) != set(range(1, len(original) + 1)):
        raise ValueError("The ledger does not cover every archived acceptance unit exactly once")
    if new_tests - cited_tests:
        raise ValueError(f"Unreferenced regressions: {new_tests - cited_tests}")
    if args.csv:
        with args.csv.open("w", newline="") as output:
            writer = csv.writer(output)
            writer.writerow(["unit", "original_id", "disposition", "evidence", "qualification", "original",
                             "test_provenance", "new_tests"])
            for n, unit in enumerate(original, 1):
                path = files[unit["file_id"]]["path"]
                line = unit["first_line"]
                entry = decisions[n]
                writer.writerow([n, f"{path}:{line}.{unit['unit']}", entry["disposition"], entry["evidence"],
                                 entry["qualification"], f"{BASE}{path}#L{line}", entry["test_provenance"], entry["new_tests"]])
    print(f"{len(original)} original units accounted for; both design briefs match their archived hashes.")
    for status, count in sorted(Counter(r["disposition"] for r in decisions.values()).items()):
        print(f"{count:4}  {status}")


if __name__ == "__main__":
    main()
