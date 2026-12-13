"""Runs the inference lab on Hugging Face Jobs instead of Modal: one job per lane, on HF's GPUs, paid with
HF credits. Each job checks this repo out at a pushed commit and runs bench/hf/job.sh in vLLM's image;
results are copied into a private bucket on your account and fetched with --collect.

    HF_TOKEN=hf_... python bench/hf/launch.py --dry                 # every GPU lane, small sweeps
    HF_TOKEN=hf_... python bench/hf/launch.py --lanes a,b,c,d,e,g   # the real thing
    HF_TOKEN=hf_... python bench/hf/launch.py --lanes g --parts search --run-id <run-id>   # re-run part of a lane
    HF_TOKEN=hf_... python bench/hf/launch.py --status <run-id>
    HF_TOKEN=hf_... python bench/hf/launch.py --collect <run-id>    # -> lab-results/<run-id>, then charts

The token needs job.write and repo.write. Lane H (CPU) is not here: it needs no GPU.
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import time
from pathlib import Path

from huggingface_hub import HfApi, Volume, get_token

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "modal"))
from config import LANE_MINUTES  # noqa: E402

IMAGE = "vllm/vllm-openai:nightly"  # same as config.VLLM_IMAGE; Inkling 2 Mini needs the nightly build
BUCKET = "offlinegpt-lab"
# HF Jobs has no H100: H200 stands in for it (more memory, same Hopper generation).
# Lane F needs two GPUs in one container that can reach each other (NIXL over CUDA IPC): two H200s.
FLAVORS = {"a": "h200", "b": "h200", "c": "h200", "d": "h200", "e": "l4x4", "f": "h200x2", "g": "l40sx1"}
DRY_FLAVORS = {"a": "l40sx1", "b": "l40sx1", "c": "l40sx1", "d": "h200", "e": "l4x4", "f": "l40sx4", "g": "l40sx1"}


def _git(*args: str) -> str:
    return subprocess.run(["git", *args], cwd=HERE, capture_output=True, text=True, check=True).stdout.strip()


def _pushed_commit() -> tuple[str, str]:
    """The checked-out commit and the public clone URL; refuses a commit the remote does not have yet."""
    commit = _git("rev-parse", "HEAD")
    url = _git("remote", "get-url", "origin")
    if not _git("branch", "-r", "--contains", commit):
        raise SystemExit(f"Push {commit[:8]} first: the jobs clone it from {url}.")
    return commit, url


def launch(api: HfApi, lanes: list[str], dry: bool, setup_only: bool = False, run_id: str | None = None, parts: str | None = None) -> None:
    namespace = api.whoami()["name"]
    api.create_bucket(f"{namespace}/{BUCKET}", private=True, exist_ok=True)
    commit, url = _pushed_commit()
    run_id = run_id or time.strftime("%Y%m%d-%H%M%S") + ("-dry" if dry else "") + ("-setup" if setup_only else "") + "-hf"
    token = get_token()
    if not token:
        raise SystemExit("Set HF_TOKEN (or log in with `hf auth login`): the jobs need it to download models and save results.")
    env = {"LAB_SETUP_ONLY": "1"} if setup_only else {}
    if parts:
        env["LAB_PARTS"] = parts
    print(f"run {run_id}: lanes {lanes}{' (dry)' if dry else ''}{f' parts {parts}' if parts else ''} at {commit[:8]}")
    for lane in lanes:
        script = (f"apt-get update -qq && apt-get install -y -qq git >/dev/null && git clone -q {url} /src && "
                  f"git -C /src checkout -q {commit} && bash /src/bench/hf/job.sh {lane} {run_id} {'--dry' if dry else ''}")
        flavor = "cpu-upgrade" if setup_only else (DRY_FLAVORS if dry else FLAVORS)[lane]
        job = api.run_job(
            image=IMAGE, command=["bash", "-c", script], flavor=flavor, env=env or None,
            secrets={"HF_TOKEN": token}, timeout=(LANE_MINUTES[lane] + 45) * 60,
            volumes=[Volume(type="bucket", source=f"{namespace}/{BUCKET}", mount_path="/bucket")],
            labels={"lab-run": run_id, "lane": lane}, name=f"lab-{lane}{'-' + parts.replace(',', '-') if parts else ''}-{run_id}",
        )
        print(f"  lane {lane}: job {job.id} on {flavor}  {job.url}")
    print(f"\nstatus:  python bench/hf/launch.py --status {run_id}\ncollect: python bench/hf/launch.py --collect {run_id}")


def status(api: HfApi, run_id: str) -> None:
    for job in api.list_jobs():
        labels = job.labels or {}
        if labels.get("lab-run") == run_id:
            print(f"lane {labels.get('lane')}: {job.status.stage}  {job.status.message or ''}  {job.id}")


def collect(api: HfApi, run_id: str) -> None:
    namespace = api.whoami()["name"]
    out = HERE.parent.parent / "lab-results" / run_id
    api.sync_bucket(f"hf://buckets/{namespace}/{BUCKET}/results/{run_id}", str(out), quiet=True)
    manifests = sorted(out.glob("manifest-*.json"))
    if manifests and not (out / "manifest.json").exists():
        shutil.copy(manifests[0], out / "manifest.json")  # the charts read one manifest for the vLLM version
    print(f"results in {out}\ncharts:  python bench/modal/charts/make_charts.py {out}\nreport:  python bench/modal/charts/make_report.py {out}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--lanes", default=",".join(FLAVORS))
    parser.add_argument("--dry", action="store_true")
    parser.add_argument("--run-id", help="add lanes to an earlier run (e.g. to re-run one that failed)")
    parser.add_argument("--parts", help="only these parts of the lanes (comma-separated), beside the run's saved results; needs --run-id")
    parser.add_argument("--setup-only", action="store_true", help="only install each lane's tools, on cheap CPU jobs")
    parser.add_argument("--status", metavar="RUN_ID")
    parser.add_argument("--collect", metavar="RUN_ID")
    args = parser.parse_args()
    api = HfApi()
    if args.status:
        return status(api, args.status)
    if args.collect:
        return collect(api, args.collect)
    lanes = [lane.strip() for lane in args.lanes.split(",") if lane.strip()]
    unknown = [lane for lane in lanes if lane not in FLAVORS]
    if unknown:
        raise SystemExit(f"Lanes {unknown} do not run on HF Jobs; choose from {sorted(FLAVORS)}.")
    if args.parts and not args.run_id:
        raise SystemExit("--parts adds to an earlier run: pass its --run-id.")
    launch(api, lanes, args.dry, args.setup_only, args.run_id, args.parts)


if __name__ == "__main__":
    main()
