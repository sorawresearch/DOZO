"""Build web paths from the pinned visual description, preserving URDF axes and scale."""

from pathlib import Path
import shutil
import xml.etree.ElementTree as ET

VENDOR = Path(__file__).resolve().parents[1] / "third_party/roarm_ws/src/roarm_main/roarm_description"


def prepare_model(out):
    """Write the URDF and referenced meshes into the caller's asset directory."""
    out.mkdir(parents=True, exist_ok=True)
    source = VENDOR / "urdf/roarm_m3"
    robot = ET.parse(source / "roarm_m3.xacro").getroot()
    for include in list(robot):
        if include.tag.startswith("{"):
            robot.remove(include)
    for material in ET.parse(source / "materials.xacro").getroot():
        robot.append(material)
    for mesh in robot.iter("mesh"):
        name = Path(mesh.attrib["filename"]).name
        shutil.copyfile(VENDOR / "meshes/roarm_m3" / name, out / name)
        mesh.set("filename", name)
    ET.ElementTree(robot).write(out / "roarm.urdf", encoding="utf-8")

if __name__ == "__main__":
    from bundle import begin

    begin()
    prepare_model(Path(__file__).resolve().parent / "public/model")
