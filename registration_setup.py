"""Launch the registration installer in an isolated Cloud Shell directory."""

from pathlib import Path
from shutil import which
from subprocess import run
from sys import argv
from tempfile import TemporaryDirectory
from zipfile import ZipFile


def main():
    if not which("npm") or not which("npx") or not which("node"):
        raise SystemExit("Open Google Cloud Shell and run python3 eyes-firestore.zip --registration there.")
    version = run(["node", "--version"], check=True, capture_output=True, text=True)
    runtime = ["node"]
    if int(version.stdout.lstrip("v").split(".")[0]) < 22:
        runtime = ["npx", "--yes", "--package=node@22", "--", "node"]
    with TemporaryDirectory(prefix="eyes-registration-") as folder:
        with ZipFile(Path(argv[0]).resolve()) as bundle:
            for filename in (
                "firebase.json", "setup.cjs", "SETUP.txt", "functions/index.js",
                "functions/package.json", "functions/package-lock.json"
            ):
                bundle.extract(filename, folder)
        command = runtime + ["setup.cjs"]
        if argv[1:] == ["--check"]:
            command.append("--check")
        return run(command, cwd=folder).returncode


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit("Setup interrupted. Choose CHECK to see whether the function is available.")
