"""Prepare the soup can that the sign-in scene's arm stacks.

Run with Blender 5.2 and no other dependencies:

    blender -b --factory-startup --python workbench/prepare_login_can.py -- CAN_USDA OUT_GLB

CAN_USDA is simready_usd/sm_food_can_tomatoSoup_a01_01.usda of food_can_tomatoSoup_a01 in the
nvidia/simready-assets dataset, revision 36657a46970b1da00d961273ede4e7b3cadffea3, with its payloads and
textures beside it. The inputs are checked by SHA-256. THIRD_PARTY.md names the source, licence and changes.
"""
import hashlib
import sys
from pathlib import Path

import bpy

SOURCE_SHA256 = {
    "simready_usd/sm_food_can_tomatoSoup_a01_01.usda": "9dd59ce2647b3c4c52b2a60cdba0bae2048129300b78edce51118016c1add562",
    "simready_usd/payloads/geometries.usd": "6c207378e77812f58bbc8767b584a95d8d673778e7e4348d62720613d8a2a2e7",
    "simready_usd/Textures/t_soup_can_tomatoSoup_a01_alb.png": "8cc1d89a51457c6c760f066c816b35a388cabf06b307076700fd9c67cb91a16f",
    "simready_usd/Textures/t_soup_can_tomatoSoup_a01_orm.png": "050bb6dcfbb0072eb7afed45c6487fe1d0c5f618a9f7cdac5e124d4348ee7f46",
}
# A can is under 100 px tall on the sign-in page, so 1200 triangles and 256 px colour suffice.
TRIANGLES = 1200

source, output = map(Path, sys.argv[sys.argv.index("--") + 1:])
for name, digest in SOURCE_SHA256.items():
    if hashlib.sha256((source.parents[1] / name).read_bytes()).hexdigest() != digest:
        raise ValueError("Unexpected NVIDIA SimReady file: " + name)
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.wm.usd_import(filepath=str(source))
meshes = [obj for obj in bpy.data.objects if obj.type == "MESH"]
if len(meshes) != 1:
    raise ValueError("Expected one can mesh, found %d." % len(meshes))
can = meshes[0]
# USD instancing leaves the mesh in a hidden prototype collection.
for collection in can.users_collection:
    collection.objects.unlink(can)
bpy.context.scene.collection.objects.link(can)
can.parent = None
can.matrix_world.identity()
# The can stands on its base at the origin, its axis on +Z.
vertices = can.data.vertices
low = [min(v.co[i] for v in vertices) for i in range(3)]
high = [max(v.co[i] for v in vertices) for i in range(3)]
for vertex in vertices:
    vertex.co.x -= (low[0] + high[0]) / 2
    vertex.co.y -= (low[1] + high[1]) / 2
    vertex.co.z -= low[2]
print("Can size (m):", [round(h - lo, 4) for lo, h in zip(low, high)])
bpy.context.view_layer.objects.active = can
can.select_set(True)
decimate = can.modifiers.new("reduce", "DECIMATE")
decimate.ratio = TRIANGLES / sum(len(p.vertices) - 2 for p in can.data.polygons)
bpy.ops.object.modifier_apply(modifier=decimate.name)
# Base colour and the occlusion-roughness-metal map only; the normal detail is below a pixel here.
for material in can.data.materials:
    nodes = material.node_tree.nodes
    for node in [n for n in nodes if n.bl_idname == "ShaderNodeNormalMap"]:
        nodes.remove(node)
for image in bpy.data.images:
    image.scale(*((256, 256) if image.name.endswith("_alb.png") else (128, 128)))
bpy.ops.export_scene.gltf(
    filepath=str(output), export_format="GLB", use_selection=True,
    export_copyright="food_can_tomatoSoup_a01 by NVIDIA Corporation, from https://huggingface.co/datasets/nvidia/simready-assets "
                     "revision 36657a46970b1da00d961273ede4e7b3cadffea3. CC BY 4.0, https://creativecommons.org/licenses/by/4.0/. "
                     "Mesh simplified, normal map removed and textures reduced by DOZO.",
    export_texcoords=True, export_normals=True, export_tangents=False, export_materials="EXPORT",
    export_image_format="JPEG", export_image_quality=82, export_attributes=False, export_extras=False,
    export_cameras=False, export_lights=False, export_animations=False, export_skins=False, export_morph=False,
    export_apply=True, export_yup=True)
