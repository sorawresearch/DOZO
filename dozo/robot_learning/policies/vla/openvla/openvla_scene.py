"""OpenVLA normalization metadata for the shared scene demonstration format."""
from dozo.robot_learning.datasets.scene_demonstrations import SceneDemonstrations


class OpenVLASceneEpisodes(SceneDemonstrations):
    def __init__(self, config, directory):
        super().__init__(config, directory)
        self.stats["gripper"] = "OpenVLA 1=open, recorded -1=open"
