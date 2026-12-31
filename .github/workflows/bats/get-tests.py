#!/usr/bin/env python3

# This script determines the tests to be run.
# Inputs (as environment variables, all are space-separated):
# TESTS The set of tests to run (e.g. "*", "containers k8s")
# PLATFORMS The set of platforms (e.g. "linux mac")
# ENGINES The set of engines (e.g. "containerd moby")
# KUBERNETES_VERSION The default Kubernetes version to use
# KUBERNETES_ALT_VERSION Alternative Kubernetes version for coverage
# The working directory must be the "bats/tests/" folder

import dataclasses
import glob
import json
from operator import attrgetter
import os
import sys
from typing import Iterator, List, Literal, NamedTuple, get_args

Platforms = Literal["linux", "mac", "win"]
Hosts = Literal["ubuntu-latest", "macos-15-intel", "windows-latest"]
Engines = Literal["containerd", "moby"]

@dataclasses.dataclass
class Result:
    """
    A Result describes a test run, which is a matrix entry.
    """
    # The name of the job: a folder, a folder and a number, or a file name
    name: str
    host: Hosts
    engine: Engines
    # The version of k3s to test
    k3sVersion: str
    # A different Kubernetes version, for testing upgrades.
    k3sAltVersion: str
    # The files or the folder to run, relative to tests/ and separated by spaces
    files: str
    # Whether the job needs the setup for networking/vpn.bats
    vpn: bool

    key = staticmethod(attrgetter("name", "host", "engine"))

class Job(NamedTuple):
    """
    A Job is a set of tests that run together, once with each engine.
    """
    name: str
    # Files, or a single folder
    files: List[str]

# The macOS runners are too slow to run some folders in a single job.  A job
# that hits the Run BATS step's two-hour timeout does not report the tests that
# it never reached.  So we split each folder into jobs that should take at most
# this many minutes.  A file that takes longer gets a job of its own.
MAX_MINUTES_ON_MAC = 40

# How many minutes a file takes on a macOS runner, with the slower of the two
# engines.  The files with 0 skip all their tests on macOS.
# In the snapshots folder, only the times for reset-and-restore and
# failed-snapshots are based on measurements; the others are guesses.
MINUTES_ON_MAC = {
    "containers/allowed-images": 16,
    "containers/auto-start": 8,
    "containers/catch-duplicate-api-patterns": 10,
    "containers/docker-buildx-python3-uname": 10,
    "containers/engine-switch": 8,
    "containers/platform": 6,
    "containers/run-rancher": 13,
    "containers/switch-engines": 15,
    "containers/volumes": 6,
    "containers/wasm": 2,
    "k8s/airgap-image-load": 25,
    "k8s/dns-search-domains": 10,
    "k8s/enable-disable-k8s": 13,
    "k8s/foreach-k3s-version": 10,
    "k8s/helm-install-rancher": 18,
    "k8s/kubernetes-restart": 23,
    "k8s/offline": 0,
    "k8s/port-forwarding": 10,
    "k8s/specify-invalid-k8s-version": 10,
    "k8s/spinkube": 17,
    "k8s/spinkube-npm": 15,
    "k8s/traefik": 22,
    "k8s/up-downgrade-k8s": 25,
    "k8s/wasm": 17,
    "networking/host-connectivity": 6,
    "networking/published-ports": 6,
    "networking/vpn": 9,
    "networking/windows-network": 0,
    "networking/windows-ports": 0,
    "profile/create-profile-output": 8,
    "profile/deployment": 18,
    "profile/system-profiles-and-host-files": 8,
    "reset/factory-reset": 22,
    "reset/factory-reset-containerd-shims": 2,
    "reset/factory-reset-snapshots": 6,
    "reset/reset": 43,
    "security/cve-2026-31431-copy-fail": 9,
    "security/cve-2026-43284-dirtyfrag": 9,
    "snapshots/create-snapshot-during-startup": 10,
    "snapshots/create-use-snapshot": 20,
    "snapshots/failed-snapshots": 28,
    "snapshots/reset-and-restore": 40,
    "snapshots/restore-legacy-snapshot": 10,
    "snapshots/restore-snapshot-after-factory-reset": 15,
    "snapshots/test-snapshot-list": 10,
    "snapshots/test_rdctl_snapshot": 2,
    "vm/macos-vm": 17,
    "vm/wsl-integration": 0,
}
DEFAULT_MINUTES_ON_MAC = 5

def split_folder(folder: str) -> Iterator[Job]:
    """
    Split the tests in a folder into jobs for macOS, in alphabetical order.
    """
    groups: List[List[str]] = [[]]
    total = 0
    for file in sorted(glob.glob(f"{folder}/*.bats")):
        minutes = MINUTES_ON_MAC.get(file.removesuffix(".bats"), DEFAULT_MINUTES_ON_MAC)
        if groups[-1] and total + minutes > MAX_MINUTES_ON_MAC:
            groups.append([])
            total = 0
        groups[-1].append(file)
        total += minutes
    if len(groups) == 1:
        yield Job(folder, [folder])
        return
    for number, files in enumerate(groups, start=1):
        yield Job(f"{folder}-{number}", files)

def resolve_test(test: str, platform: Platforms) -> Iterator[Job]:
    """
    Given a test spec, convert that to a list of jobs.
    """
    # A glob can also match folders and files that don't have any tests.
    matches = [match for match in glob.glob(test)
               if match.endswith(".bats") or glob.glob(f"{match}/*.bats")]
    # If we can't glob the test, use it as-is.
    for match in matches or (test,):
        match = match.removesuffix("/")
        if platform == "mac" and os.path.isdir(match):
            yield from split_folder(match)
        elif not os.access(match, os.R_OK) and os.access(f"{match}.bats", os.R_OK):
            yield Job(f"{match}.bats", [f"{match}.bats"])
        else:
            yield Job(match, [match])

# The extensions test images compile Go inside the guest, and macos-15-intel
# corrupts CPU-bound processes there.  So the suite fails on macOS for reasons
# that say nothing about Rancher Desktop.  Building the binaries outside
# the guest would let it run there again.
SKIP_ON_MACOS = ("extensions",)

# These tests only run on macOS or Windows.
SKIP_ON_LINUX = ("vm",)

def skip_test(test: Result) -> bool:
    """
    Check if a given test should be skipped.
    """
    suite = test.files.split("/")[0]
    if test.host == "macos-15-intel":
        return suite in SKIP_ON_MACOS
    return test.host == "ubuntu-latest" and suite in SKIP_ON_LINUX

results: List[Result] = list()
errors: bool = False

for test in (os.environ.get("TESTS", None) or "*").split():
    platforms: List[Platforms] = os.environ.get("PLATFORMS", "").split() or get_args(Platforms)
    engines: List[Engines] = os.environ.get("ENGINES", "").split() or get_args(Engines)
    for platform in platforms:
      host: Hosts = {
         "linux": "ubuntu-latest",
         "mac": "macos-15-intel",
         "win": "windows-latest",
      }[platform]
      for job in resolve_test(test, platform):
          if not all(os.access(file, os.R_OK) for file in job.files):
              errors = True
              print(f"Failed to find test {job.name}", file=sys.stderr)
              continue
          for engine in engines:
            # To get some coverage of different Kubernetes versions, pick the
            # version depending on the container engine; one gets the old version
            # we previously tested, the other gets the maximum version
            # of k3s that is supported by the Rancher helm chart.  These values
            # come from the environment.
            k3sVersion = os.environ.get("KUBERNETES_VERSION", "")
            k3sAltVersion = os.environ.get("KUBERNETES_ALT_VERSION", "")
            if k3sVersion == "" or k3sAltVersion == "":
               raise "Either KUBERNETES_VERSION or KUBERNETES_ALT_VERSION is unset"
            if engine == "containerd":
              (k3sAltVersion, k3sVersion) = (k3sVersion, k3sAltVersion)

            vpn = not {"networking", "networking/vpn.bats"}.isdisjoint(job.files)
            result = Result(name=job.name, host=host, engine=engine,
                            k3sVersion=k3sVersion, k3sAltVersion=k3sAltVersion,
                            files=" ".join(job.files), vpn=vpn)
            if not skip_test(result):
                results.append(result)

dicts = [dataclasses.asdict(x) for x in sorted(results, key=Result.key)]

output = os.environ.get("GITHUB_OUTPUT", None)
if output is not None:
  with open(output, "a") as file:
    print(f"tests={json.dumps(dicts)}", file=file)

json.dump(dicts, sys.stdout, indent=2)

if errors:
    raise FileNotFoundError("Some tests were not found")
