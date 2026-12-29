"""Unit tests for Qwen Image 2.1 FP8 / Turbo variants, shared env, and VRAM placement."""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from runners import runner


class Qwen21VariantsTest(unittest.TestCase):
    def test_models_json_variants(self):
        data = json.loads((ROOT / "models.json").read_text())
        by_id = {m["id"]: m for m in data["models"]}

        for mid in ("qwen-image-2.1", "qwen-image-2.1-fp8", "qwen-image-2.1-turbo", "qwen-image-2.1-turbo-fp8"):
            self.assertIn(mid, by_id)
            m = by_id[mid]
            self.assertEqual(m["family"], "qwen-image-2.1")
            self.assertTrue(m["supports_reference_image"])

        self.assertEqual(by_id["qwen-image-2.1"]["defaults"]["steps"], 40)
        self.assertEqual(by_id["qwen-image-2.1-fp8"]["precision"], "fp8")
        self.assertEqual(by_id["qwen-image-2.1-fp8"]["repo_id"], "Qwen/Qwen-Image-2.1")
        self.assertEqual(by_id["qwen-image-2.1-fp8"]["env_id"], "qwen-image-2.1")
        self.assertEqual(by_id["qwen-image-2.1-fp8"]["weights_id"], "qwen-image-2.1")

        self.assertEqual(by_id["qwen-image-2.1-turbo"]["repo_id"], "Qwen/Qwen-Image-2.1-Turbo")
        self.assertEqual(by_id["qwen-image-2.1-turbo"]["defaults"]["steps"], 8)
        self.assertEqual(by_id["qwen-image-2.1-turbo"]["env_id"], "qwen-image-2.1")

        self.assertEqual(by_id["qwen-image-2.1-turbo-fp8"]["repo_id"], "Qwen/Qwen-Image-2.1-Turbo")
        self.assertEqual(by_id["qwen-image-2.1-turbo-fp8"]["defaults"]["steps"], 8)
        self.assertEqual(by_id["qwen-image-2.1-turbo-fp8"]["precision"], "fp8")
        self.assertEqual(by_id["qwen-image-2.1-turbo-fp8"]["env_id"], "qwen-image-2.1")
        self.assertEqual(by_id["qwen-image-2.1-turbo-fp8"]["weights_id"], "qwen-image-2.1-turbo")

    def test_qwen21_vram_placement(self):
        # BF16 (~33.1 GB): resident on 48 GB+ (L40S, A6000, PRO 6000), offload on <44 GB
        self.assertEqual(runner._qwen21_placement(None, 95.0), (False, False))
        self.assertEqual(runner._qwen21_placement("bf16", 47.5), (False, False))
        self.assertEqual(runner._qwen21_placement(None, 31.5), (False, True))
        self.assertEqual(runner._qwen21_placement(None, 23.6), (False, True))

        # FP8 (~17.9 GB): resident on 32 GB+ (PRO 4500, 5090, L40S), offload on 24 GB
        self.assertEqual(runner._qwen21_placement("fp8", 47.5), (True, False))
        self.assertEqual(runner._qwen21_placement("fp8", 31.5), (True, False))
        self.assertEqual(runner._qwen21_placement("fp8", 23.6), (True, True))


if __name__ == "__main__":
    unittest.main()
