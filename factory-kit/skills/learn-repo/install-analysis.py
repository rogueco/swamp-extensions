"""Install selected, pinned factory tools. Run separately from read-only discovery."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("tools", choices=("web", "go"), nargs="+")
    args = cli.parse_args()
    here = Path(__file__).resolve().parent
    controller = here.parents[1]
    if controller.name in {".agents", ".claude", ".kiro", ".cursor"}:
        controller = controller.parent
    dest = controller / ".swamp/static-tools"
    if dest.resolve() != dest:
        cli.error("Refusing redirected tool directory")
    for tool in sorted(set(args.tools)):
        folder = dest / ("web" if tool == "web" else "bin")
        if folder.resolve() != folder:
            cli.error("Refusing redirected tool directory")
        folder.mkdir(parents=True, exist_ok=True)
        if tool == "web":
            for name in ("package.json", "package-lock.json"):
                if (folder / name).is_symlink():
                    cli.error("Refusing redirected package file")
                shutil.copyfile(here / "web" / name, folder / name)
            subprocess.run(
                ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
                cwd=folder,
                check=True,
            )
        else:
            subprocess.run(
                [
                    "go",
                    "install",
                    "github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.16.0",
                ],
                cwd=folder,
                env={**os.environ, "GOBIN": str(folder)},
                check=True,
            )


if __name__ == "__main__":
    main()
