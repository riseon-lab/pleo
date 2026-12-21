"""Pure-PyTorch RIFE v4.25/v4.26 arbitrary-FPS video frame interpolator.

Loads official Comfy-Org/Frame-Interpolation `.safetensors` checkpoints
(`rife_v4.26.safetensors`, `rife_v4.26_heavy.safetensors`, `rife_v4.25*.safetensors`)
using standard PyTorch ops (`F.grid_sample`, `F.interpolate`) — no CuPy or
custom CUDA extensions, so it runs cleanly on Blackwell (RTX PRO 6000) and
older NVIDIA GPUs alike.

Streams frames pair-by-pair from PyAV directly into an H.264 (`libx264` /
`yuv420p`) MP4 so memory usage stays constant regardless of video length.
"""
from __future__ import annotations

import argparse
import math
from pathlib import Path
from typing import Callable, Optional


def compute_sample_schedule(num_frames: int, src_fps: float, target_fps: float) -> list[tuple[int, int, float]]:
    """Compute (idx0, idx1, t) tuples to resample `num_frames` at `src_fps` to `target_fps`.

    Preserves exact clip duration `(num_frames - 1) / src_fps`, snaps exact
    source frames (`t == 0.0` or `1.0`), and uses continuous `t in (0, 1)` for
    arbitrary non-integer ratios (e.g. 16 -> 30 fps or 20 -> 30/60 fps).
    """
    if num_frames <= 0:
        return []
    if num_frames == 1 or src_fps <= 0 or target_fps <= 0:
        return [(0, 0, 0.0)]

    max_src = num_frames - 1
    out_count = max(2, int(math.floor(max_src * (target_fps / src_fps) + 1e-6)) + 1)
    ratio = src_fps / target_fps
    schedule: list[tuple[int, int, float]] = []
    for k in range(out_count):
        u = min(float(max_src), k * ratio)
        i0 = int(math.floor(u))
        if i0 >= max_src:
            schedule.append((max_src, max_src, 0.0))
            continue
        t = u - i0
        if t < 1e-4:
            schedule.append((i0, i0, 0.0))
        elif t > 1.0 - 1e-4:
            schedule.append((i0 + 1, i0 + 1, 0.0))
        else:
            schedule.append((i0, i0 + 1, t))
    return schedule


def _build_ifnet_classes():
    import torch
    import torch.nn as nn
    import torch.nn.functional as F

    def _warp(img: torch.Tensor, flow: torch.Tensor, warp_grids: dict) -> torch.Tensor:
        b, _, h, w = img.shape
        base_grid, flow_div = warp_grids[(h, w)]
        flow_norm = torch.cat([flow[:, 0:1] / flow_div[0], flow[:, 1:2] / flow_div[1]], dim=1).float()
        grid = (base_grid.expand(b, -1, -1, -1) + flow_norm).permute(0, 2, 3, 1)
        return F.grid_sample(
            img.float(), grid, mode="bilinear", padding_mode="border", align_corners=True
        ).to(img.dtype)

    class Head(nn.Module):
        def __init__(self, out_ch: int = 4):
            super().__init__()
            self.cnn0 = nn.Conv2d(3, 16, 3, 2, 1)
            self.cnn1 = nn.Conv2d(16, 16, 3, 1, 1)
            self.cnn2 = nn.Conv2d(16, 16, 3, 1, 1)
            self.cnn3 = nn.ConvTranspose2d(16, out_ch, 4, 2, 1)
            self.relu = nn.LeakyReLU(0.2, True)

        def forward(self, x: torch.Tensor) -> torch.Tensor:
            x = self.relu(self.cnn0(x))
            x = self.relu(self.cnn1(x))
            x = self.relu(self.cnn2(x))
            return self.cnn3(x)

    class ResConv(nn.Module):
        def __init__(self, c: int):
            super().__init__()
            self.conv = nn.Conv2d(c, c, 3, 1, 1)
            self.beta = nn.Parameter(torch.ones((1, c, 1, 1)))
            self.relu = nn.LeakyReLU(0.2, True)

        def forward(self, x: torch.Tensor) -> torch.Tensor:
            return self.relu(torch.addcmul(x, self.conv(x), self.beta))

    class IFBlock(nn.Module):
        def __init__(self, in_planes: int, c: int = 64):
            super().__init__()
            self.conv0 = nn.Sequential(
                nn.Sequential(nn.Conv2d(in_planes, c // 2, 3, 2, 1), nn.LeakyReLU(0.2, True)),
                nn.Sequential(nn.Conv2d(c // 2, c, 3, 2, 1), nn.LeakyReLU(0.2, True)),
            )
            self.convblock = nn.Sequential(*(ResConv(c) for _ in range(8)))
            self.lastconv = nn.Sequential(
                nn.ConvTranspose2d(c, 4 * 13, 4, 2, 1),
                nn.PixelShuffle(2),
            )

        def forward(self, x: torch.Tensor, flow: Optional[torch.Tensor] = None, scale: int = 1):
            x = F.interpolate(x, scale_factor=1.0 / scale, mode="bilinear", align_corners=False)
            if flow is not None:
                flow = F.interpolate(flow, scale_factor=1.0 / scale, mode="bilinear", align_corners=False) / scale
                x = torch.cat((x, flow), dim=1)
            feat = self.convblock(self.conv0(x))
            tmp = F.interpolate(self.lastconv(feat), scale_factor=scale, mode="bilinear", align_corners=False)
            return tmp[:, :4] * scale, tmp[:, 4:5], tmp[:, 5:]

    class IFNet(nn.Module):
        def __init__(self, head_ch: int = 4, channels: tuple[int, ...] = (192, 128, 96, 64, 32)):
            super().__init__()
            self.encode = Head(out_ch=head_ch)
            block_in = [7 + 2 * head_ch] + [8 + 4 + 8 + 2 * head_ch] * 4
            self.blocks = nn.ModuleList([IFBlock(block_in[i], channels[i]) for i in range(5)])
            self.scale_list = [16, 8, 4, 2, 1]
            self.pad_align = 64
            self._warp_grids: dict = {}

        def _build_warp_grids(self, h: int, w: int, device: torch.device) -> None:
            if (h, w) in self._warp_grids:
                return
            self._warp_grids = {}
            grid_y, grid_x = torch.meshgrid(
                torch.linspace(-1.0, 1.0, h, device=device, dtype=torch.float32),
                torch.linspace(-1.0, 1.0, w, device=device, dtype=torch.float32),
                indexing="ij",
            )
            self._warp_grids[(h, w)] = (
                torch.stack((grid_x, grid_y), dim=0).unsqueeze(0),
                torch.tensor([(w - 1.0) / 2.0, (h - 1.0) / 2.0], dtype=torch.float32, device=device),
            )

        def warp(self, img: torch.Tensor, flow: torch.Tensor) -> torch.Tensor:
            return _warp(img, flow, self._warp_grids)

        def extract_features(self, img: torch.Tensor) -> torch.Tensor:
            return self.encode(img)

        def forward(
            self,
            img0: torch.Tensor,
            img1: torch.Tensor,
            timestep: float = 0.5,
            cache: Optional[dict] = None,
        ) -> torch.Tensor:
            b, _, h, w = img0.shape
            ts = torch.full((b, 1, h, w), float(timestep), device=img0.device, dtype=img0.dtype)
            self._build_warp_grids(h, w, img0.device)

            f0 = cache["img0"] if (cache and "img0" in cache) else self.encode(img0)
            f1 = cache["img1"] if (cache and "img1" in cache) else self.encode(img1)
            flow = mask = feat = None
            warped_img0, warped_img1 = img0, img1
            for i, block in enumerate(self.blocks):
                if flow is None:
                    flow, mask, feat = block(
                        torch.cat((img0, img1, f0, f1, ts), dim=1),
                        None,
                        scale=self.scale_list[i],
                    )
                else:
                    fd, mask, feat = block(
                        torch.cat((
                            warped_img0,
                            warped_img1,
                            self.warp(f0, flow[:, :2]),
                            self.warp(f1, flow[:, 2:4]),
                            ts,
                            mask,
                            feat,
                        ), dim=1),
                        flow,
                        scale=self.scale_list[i],
                    )
                    flow = flow + fd
                warped_img0 = self.warp(img0, flow[:, :2])
                warped_img1 = self.warp(img1, flow[:, 2:4])
            return torch.lerp(warped_img1, warped_img0, torch.sigmoid(mask))

    return IFNet


def detect_rife_config(state_dict: dict) -> tuple[int, tuple[int, ...]]:
    head_ch = int(state_dict["encode.cnn3.weight"].shape[1])
    channels = []
    for i in range(5):
        key = f"blocks.{i}.conv0.1.0.weight"
        if key in state_dict:
            channels.append(int(state_dict[key].shape[0]))
    if len(channels) != 5:
        raise ValueError(f"Unsupported RIFE checkpoint: expected 5 blocks, found {len(channels)}")
    return head_ch, tuple(channels)


def load_rife_model(weights_path: Path, device: str = "cuda"):
    import torch
    from safetensors.torch import load_file

    state_dict = load_file(str(weights_path))
    head_ch, channels = detect_rife_config(state_dict)
    IFNet = _build_ifnet_classes()
    model = IFNet(head_ch=head_ch, channels=channels)
    model.load_state_dict(state_dict, strict=True)
    model.eval()
    dev = torch.device(device)
    dtype = torch.float16 if dev.type == "cuda" else torch.float32
    model.to(device=dev, dtype=dtype)
    return model, dev, dtype


def _probe_video(src_mp4: Path) -> tuple[int, int, float, int]:
    import av

    in_ct = av.open(str(src_mp4))
    try:
        vs = in_ct.streams.video[0]
        fps = float(vs.average_rate) if vs.average_rate else 16.0
        w, h = vs.width, vs.height
        count = 0
        for _ in in_ct.decode(video=0):
            count += 1
        return w, h, fps, count
    finally:
        in_ct.close()


def interpolate_video(
    src_mp4: Path,
    dst_mp4: Path,
    weights_path: Path,
    target_fps: float,
    *,
    scene_threshold: float = 0.35,
    log: Optional[Callable[[str], None]] = None,
) -> tuple[int, int, float, int]:
    """Interpolate `src_mp4` to `target_fps` using RIFE v4.25/v4.26 and write H.264 `dst_mp4`."""
    import av
    import numpy as np
    import torch
    import torch.nn.functional as F

    emit = log or (lambda msg: print(msg, flush=True))
    w, h, src_fps, num_frames = _probe_video(src_mp4)
    if num_frames == 0:
        raise RuntimeError("Input video contains no decodable frames")

    out_w = w - (w % 2)
    out_h = h - (h % 2)
    effective_fps = float(target_fps)

    if effective_fps <= src_fps + 0.1 or num_frames < 2:
        emit(f"[rife] Source is already {src_fps:.1f} fps (target {effective_fps:.0f} fps) — re-encoding H.264…")
        _copy_reencode_h264(src_mp4, dst_mp4, out_w, out_h, src_fps)
        return out_w, out_h, src_fps, num_frames

    device_str = "cuda" if torch.cuda.is_available() else "cpu"
    emit(f"[rife] Loading {weights_path.name} on {device_str} ({src_fps:.1f} → {effective_fps:.0f} fps)…")
    model, dev, dtype = load_rife_model(weights_path, device=device_str)

    schedule = compute_sample_schedule(num_frames, src_fps, effective_fps)

    align = model.pad_align
    pad_r = (align - (out_w % align)) % align
    pad_b = (align - (out_h % align)) % align

    def to_tensor(rgb_np: np.ndarray) -> torch.Tensor:
        t = torch.from_numpy(rgb_np).to(device=dev, dtype=dtype).permute(2, 0, 1).unsqueeze(0) / 255.0
        if pad_r or pad_b:
            t = F.pad(t, (0, pad_r, 0, pad_b), mode="replicate")
        return t

    def from_tensor(t: torch.Tensor) -> np.ndarray:
        if pad_r or pad_b:
            t = t[:, :, :out_h, :out_w]
        return (t.squeeze(0).clamp(0.0, 1.0).mul(255.0).round().to(torch.uint8).permute(1, 2, 0).cpu().numpy())

    out_ct = av.open(str(dst_mp4), mode="w", format="mp4", options={"movflags": "faststart"})
    out_vs = out_ct.add_stream("libx264", rate=int(round(effective_fps)))
    out_vs.width = out_w
    out_vs.height = out_h
    out_vs.pix_fmt = "yuv420p"
    out_vs.options = {"crf": "17", "preset": "medium"}

    in_ct = av.open(str(src_mp4))
    total_out = len(schedule)
    written = 0
    last_pct = -1

    def write_rgb(rgb_np: np.ndarray) -> None:
        nonlocal written, last_pct
        vf = av.VideoFrame.from_ndarray(rgb_np, format="rgb24").reformat(format="yuv420p")
        for pkt in out_vs.encode(vf):
            out_ct.mux(pkt)
        written += 1
        pct = int(written * 100 / total_out)
        if pct >= last_pct + 10 or written == total_out:
            last_pct = pct
            emit(f"[rife] Interpolating frames… {written}/{total_out} ({pct}%)")

    try:
        dec_iter = in_ct.decode(video=0)

        def next_rgb() -> np.ndarray:
            frm = next(dec_iter)
            if frm.width != out_w or frm.height != out_h:
                frm = frm.reformat(width=out_w, height=out_h, format="rgb24")
            else:
                frm = frm.reformat(format="rgb24")
            return frm.to_ndarray(format="rgb24")

        prev_idx = 0
        prev_rgb = next_rgb()
        prev_t: Optional[torch.Tensor] = None
        prev_feat: Optional[torch.Tensor] = None
        curr_idx = -1
        curr_rgb: Optional[np.ndarray] = None
        curr_t: Optional[torch.Tensor] = None
        curr_feat: Optional[torch.Tensor] = None
        last_diff_pair: Optional[tuple[int, int]] = None
        last_diff_val = 0.0

        with torch.inference_mode():
            for i0, i1, t in schedule:
                while prev_idx < i0:
                    if curr_idx == prev_idx + 1 and curr_rgb is not None:
                        prev_idx, prev_rgb, prev_t, prev_feat = curr_idx, curr_rgb, curr_t, curr_feat
                        curr_idx, curr_rgb, curr_t, curr_feat = -1, None, None, None
                    else:
                        prev_idx += 1
                        prev_rgb = next_rgb()
                        prev_t = None
                        prev_feat = None

                if i1 == i0:
                    write_rgb(prev_rgb)
                    continue

                if curr_idx != i1:
                    curr_rgb = next_rgb()
                    curr_idx = i1
                    curr_t = None
                    curr_feat = None

                if prev_t is None:
                    prev_t = to_tensor(prev_rgb)
                if curr_t is None:
                    curr_t = to_tensor(curr_rgb)

                if last_diff_pair != (i0, i1):
                    last_diff_val = float((prev_t - curr_t).abs().mean().item())
                    last_diff_pair = (i0, i1)

                # Hard scene-cut guard: avoid smearing unrelated shots together.
                if last_diff_val > scene_threshold:
                    write_rgb(prev_rgb if t < 0.5 else curr_rgb)
                    continue

                if prev_feat is None:
                    prev_feat = model.extract_features(prev_t)
                if curr_feat is None:
                    curr_feat = model.extract_features(curr_t)

                mid = model(prev_t, curr_t, timestep=t, cache={"img0": prev_feat, "img1": curr_feat})
                write_rgb(from_tensor(mid))

        for pkt in out_vs.encode():
            out_ct.mux(pkt)
    finally:
        in_ct.close()
        out_ct.close()

    emit(f"[rife] Done {out_w}x{out_h} @ {effective_fps:.0f}fps ({written} frames)")
    return out_w, out_h, effective_fps, written


def _copy_reencode_h264(src_mp4: Path, dst_mp4: Path, out_w: int, out_h: int, fps: float) -> None:
    import av

    in_ct = av.open(str(src_mp4))
    out_ct = av.open(str(dst_mp4), mode="w", format="mp4", options={"movflags": "faststart"})
    rate = in_ct.streams.video[0].average_rate or int(round(fps))
    out_vs = out_ct.add_stream("libx264", rate=rate)
    out_vs.width = out_w
    out_vs.height = out_h
    out_vs.pix_fmt = "yuv420p"
    out_vs.options = {"crf": "17", "preset": "medium"}
    try:
        for frm in in_ct.decode(video=0):
            if frm.width != out_w or frm.height != out_h:
                frm = frm.reformat(width=out_w, height=out_h, format="yuv420p")
            else:
                frm = frm.reformat(format="yuv420p")
            for pkt in out_vs.encode(frm):
                out_ct.mux(pkt)
        for pkt in out_vs.encode():
            out_ct.mux(pkt)
    finally:
        in_ct.close()
        out_ct.close()


def main() -> None:
    ap = argparse.ArgumentParser(description="RIFE v4.25/v4.26 arbitrary-FPS video interpolator")
    ap.add_argument("--input", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--weights", required=True)
    ap.add_argument("--target-fps", type=float, required=True)
    args = ap.parse_args()

    interpolate_video(Path(args.input), Path(args.output), Path(args.weights), args.target_fps)


if __name__ == "__main__":
    main()
