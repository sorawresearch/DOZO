"""Validate split, frame/action, token and adapter contracts on small inputs."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np

from dozo.robot_learning.policies.vla.openvla.openvla_finetune import load_openvla_checkpoint, summarize
from dozo.data.integrity import digest_json, file_hash
from dozo.robot_learning.policies.vla.openvla.openvla_libero import OpenVLALiberoEpisodes, encode_openvla_action, native_action, normalize


class VlaSmokeContractTest(unittest.TestCase):
    def test_reference_mapping_and_gripper_roundtrip(self):
        stats = {"q01": [-1.] * 6 + [0.], "q99": [1.] * 7}
        for grip in (-1, 1):
            native = np.array([-.9, .8, -.5, .2, 0, .7, grip])
            transformed = normalize(native, stats)
            self.assertEqual(transformed[-1], (1 - grip)/2)
            np.testing.assert_allclose(native_action(transformed, stats), native)
        np.testing.assert_equal(encode_openvla_action(np.array([-1, 0, 1]), 32000, 256), [31999, 31872, 31744])

    def test_invalid_generation_stays_in_token_denominator(self):
        row = dict(predicted_tokens=[4]*7, target_tokens=[4]*7, target=[0.]*7,
                   normalized_target=[0.]*7, normalized_prediction=[0.]*7, prediction=[0.]*7, inference_ms=10.)
        bad = {**row, "predicted_tokens": [], "prediction": None, "normalized_prediction": None}
        summary = summarize([row, bad])
        self.assertEqual((summary["samples"], summary["valid_samples"], summary["token_accuracy"]), (2, 1, .5))
        self.assertIsNone(summarize([bad])["action_mae"])

    def test_prepare_recovers_verified_partial_and_reuses_file(self):
        from dozo.robot_learning.policies.vla.openvla.openvla_prepare import fetch
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "weights.bin"
            path.with_suffix(".bin.partial").write_bytes(b"whole")
            with patch("dozo.hub.verified_download.subprocess.run") as download:
                for _ in range(2):
                    fetch("unused", path, lambda p: p.read_bytes() == b"whole")
                download.assert_not_called()
                path.write_bytes(b"modified")
                with self.assertRaisesRegex(ValueError, "existing file"):
                    fetch("unused", path, lambda p: p.read_bytes() == b"whole")

    def test_persisted_adapter_integrity(self):
        with TemporaryDirectory() as tmp:
            run = Path(tmp); ckpt = run/"checkpoint"; ckpt.mkdir()
            for name in ("adapter_model.safetensors", "normalization.json", "adapter_config.json"):
                (ckpt/name).write_bytes(name.encode())
            cfg = {"seed": 23}; (run/"profile.json").write_text(json.dumps(cfg))
            report = {"profile_sha256":digest_json(cfg), "checkpoint_sha256":{p.name:file_hash(p) for p in ckpt.iterdir()}}
            (run/"report.json").write_text(json.dumps(report))
            self.assertEqual(load_openvla_checkpoint(run), (cfg,ckpt))
            (ckpt/"adapter_model.safetensors").write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError,"failed verification"):
                load_openvla_checkpoint(run)

    def test_manifest_split_orientation_and_train_only_normalization(self):
        import h5py
        with TemporaryDirectory() as tmp:
            path = Path(tmp)/"pick_bowl_demo.hdf5"
            with h5py.File(path,"w") as h5:
                data=h5.create_group("data")
                data.attrs["problem_info"]=json.dumps({"language_instruction":"pick bowl"})
                for i in (0, 1):
                    episode=data.create_group(f"demo_{i}")
                    actions=np.full((3,7), .75 if i else -.25); actions[:,6]=1.
                    episode.create_dataset("actions",data=actions)
                    pixels=np.zeros((3, 3, 3, 3),dtype=np.uint8); pixels[1, 0, 0]=23
                    episode.create_dataset("obs/agentview_rgb",data=pixels)
            cfg=dict(dataset_root=tmp,tasks=["pick_bowl"], dataset_sha256={"pick_bowl":file_hash(path)},
                     train_episodes=[0],validation_episodes=[1],train_frames_per_episode=3,validation_frames_per_episode=3,
                     quantile_bounds=[.01,.99])
            ds=OpenVLALiberoEpisodes(cfg)
            self.assertEqual(ds.stats["q99"][:6], [-.25]*6)
            self.assertFalse(set(ds.samples("train")) & set(ds.samples("validation")))
            image,native,_=ds.read(ds.samples("validation")[1])
            self.assertEqual(image.getpixel((2,2)),(23,23,23))
            self.assertEqual(native[0],.75)
            with self.assertRaisesRegex(ValueError,"distinct whole episodes"):
                OpenVLALiberoEpisodes({**cfg,"validation_episodes":[0]})
            with self.assertRaisesRegex(ValueError,"differs from"):
                OpenVLALiberoEpisodes({**cfg,"dataset_sha256":{"pick_bowl":"0"*64}})
