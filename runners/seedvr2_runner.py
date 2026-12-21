"""Standalone SeedVR2 upscaler wrapper executed inside the upscaler venv.

Invokes numz/ComfyUI-SeedVR2_VideoUpscaler's inference_cli.py with Blackwell-safe
defaults (--attention_mode sdpa, automatic offload/tiling for <48 GB GPUs) and
re-encodes video outputs into browser-compatible H.264 MP4 via PyAV.
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path


def _reencode_h264(src_mp4: Path, dst_mp4: Path) -> tuple[int, int, float]:
    """Re-encode OpenCV's mp4v output into universal H.264 (yuv420p) for browsers."""
    import av

    in_ct = av.open(str(src_mp4))
    in_vs = in_ct.streams.video[0]
    fps = float(in_vs.average_rate) if in_vs.average_rate else 16.0
    width = in_vs.width
    height = in_vs.height
    # H.264 yuv420p requires even dimensions.
    out_w = width - (width % 2)
    out_h = height - (height % 2)

    out_ct = av.open(str(dst_mp4), mode="w", format="mp4", options={"movflags": "faststart"})
    rate = in_vs.average_rate or 16
    out_vs = out_ct.add_stream("libx264", rate=rate)
    out_vs.width = out_w
    out_vs.height = out_h
    out_vs.pix_fmt = "yuv420p"
    out_vs.options = {"crf": "17", "preset": "medium"}

    try:
        for frame in in_ct.decode(video=0):
            if frame.width != out_w or frame.height != out_h:
                frame = frame.reformat(width=out_w, height=out_h, format="yuv420p")
            else:
                frame = frame.reformat(format="yuv420p")
            for pkt in out_vs.encode(frame):
                out_ct.mux(pkt)
        for pkt in out_vs.encode():
            out_ct.mux(pkt)
    finally:
        in_ct.close()
        out_ct.close()
    return out_w, out_h, fps


def build_cli_cmd(
    cli_script: Path,
    input_path: str,
    raw_out: Path,
    *,
    kind: str,
    model_dir: str,
    dit_model: str,
    resolution: int,
    color_correction: str,
    seed: int,
    batch_size: int,
    total_gib: float,
) -> list[str]:
    cmd = [
        sys.executable, str(cli_script),
        input_path,
        "--output", str(raw_out),
        "--output_format", "mp4" if kind == "video" else "png",
        "--model_dir", model_dir,
        "--dit_model", dit_model,
        "--resolution", str(resolution),
        "--max_resolution", "2160" if kind == "video" else "4096",
        "--color_correction", color_correction,
        "--seed", str(seed),
        "--attention_mode", "sdpa",
    ]
    if kind == "video":
        cmd.extend(["--video_backend", "opencv", "--batch_size", str(batch_size), "--uniform_batch_size"])
    else:
        cmd.extend(["--batch_size", "1"])

    # Keep models resident on 80-96 GB GPUs (RTX PRO 6000 / A100 / H100);
    # enable offload + VAE tiling automatically on smaller 16-48 GB cards.
    if total_gib < 48:
        cmd.extend([
            "--dit_offload_device", "cpu",
            "--vae_offload_device", "cpu",
            "--vae_encode_tiled",
            "--vae_decode_tiled",
        ])
        if total_gib < 26 and "7b" in dit_model and "fp16" in dit_model:
            cmd.extend(["--blocks_to_swap", "16"])
    elif resolution >= 2160 and kind == "video":
        cmd.extend(["--vae_encode_tiled", "--vae_decode_tiled"])
    return cmd


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--runtime-dir", required=True)
    ap.add_argument("--model-dir", required=True)
    ap.add_argument("--dit-model", required=True)
    ap.add_argument("--input", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--kind", choices=["image", "video"], required=True)
    ap.add_argument("--resolution", type=int, default=1440)
    ap.add_argument("--color-correction", default="lab")
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--batch-size", type=int, default=5)
    ap.add_argument("--target-fps", type=float, default=0.0)
    ap.add_argument("--rife-weights", default="")
    args = ap.parse_args()

    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("SeedVR2 upscaling requires a CUDA GPU")

    total_gib = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)
    print(f"[seedvr2] GPU detected: {torch.cuda.get_device_name(0)} ({total_gib:.1f} GiB)", flush=True)

    runtime_dir = Path(args.runtime_dir)
    cli_script = runtime_dir / "inference_cli.py"
    if not cli_script.is_file():
        raise RuntimeError(f"SeedVR2 runtime missing at {cli_script}")

    out_path = Path(args.output)
    raw_out = out_path.with_name(out_path.stem + "_raw" + out_path.suffix) if args.kind == "video" else out_path

    cmd = build_cli_cmd(
        cli_script,
        args.input,
        raw_out,
        kind=args.kind,
        model_dir=args.model_dir,
        dit_model=args.dit_model,
        resolution=args.resolution,
        color_correction=args.color_correction,
        seed=args.seed,
        batch_size=args.batch_size,
        total_gib=total_gib,
    )

    env = os.environ.copy()
    env["HF_XET_HIGH_PERFORMANCE"] = "1"
    print(f"[seedvr2] running {args.dit_model} → {args.resolution}p ({args.kind})", flush=True)
    proc = subprocess.Popen(
        cmd, cwd=str(runtime_dir), env=env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
    )
    assert proc.stdout is not None
    for line in proc.stdout:
        print(line, end="", flush=True)
    rc = proc.wait()
    if rc != 0:
        raise SystemExit(rc)

    # Locate the actual output file (inference_cli may write into a directory or exact path).
    produced = raw_out
    if not produced.is_file():
        candidates = sorted(
            [p for p in raw_out.parent.glob(f"*{raw_out.suffix}") if p.is_file() and p.resolve() != Path(args.input).resolve()],
            key=lambda p: p.stat().st_mtime, reverse=True,
        )
        if not candidates:
            raise RuntimeError("SeedVR2 completed without producing an output file")
        produced = candidates[0]

    if args.kind == "video":
        if args.target_fps > 0 and args.rife_weights:
            print(f"[seedvr2] boosting frame rate to {args.target_fps:.0f} fps with RIFE v4.26…", flush=True)
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            import rife_vfi
            w, h, fps, _ = rife_vfi.interpolate_video(produced, out_path, Path(args.rife_weights), args.target_fps)
            print(f"[seedvr2] done {w}x{h} @ {fps:.1f}fps", flush=True)
        else:
            print("[seedvr2] encoding browser-ready H.264 MP4…", flush=True)
            w, h, fps = _reencode_h264(produced, out_path)
            print(f"[seedvr2] done {w}x{h} @ {fps:.1f}fps", flush=True)
        if produced != out_path:
            produced.unlink(missing_ok=True)
    elif produced != out_path:
        os.replace(produced, out_path)


if __name__ == "__main__":
    main()
