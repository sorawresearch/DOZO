"""Read the bound USD preview-surface graph without executing publisher shaders."""
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from pxr import UsdShade


# Keep the most visible channels when only a subset fits the transfer budget.
TEXTURE_CHANNELS = ('diffuseColor', 'opacity', 'emissiveColor', 'normal', 'roughness', 'metallic', 'occlusion')


@dataclass(frozen=True)
class Texture:
    path: str
    channel: str
    uv: str
    scale: tuple
    rotation: float
    translation: tuple
    wrap: tuple
    space: str

    @property
    def mapping(self):
        return self.uv, self.scale, self.rotation, self.translation


@dataclass
class Surface:
    name: str
    color: tuple = (0.18, 0.18, 0.18)
    opacity: float = 1.
    metal: float = 0.
    rough: float = .5
    emissive: tuple = (0., 0., 0.)
    ior: float = 1.5
    cutoff: float = 0.
    glass: bool = False
    coat: float = 0.
    coat_rough: float = .01
    display: bool = False
    maps: dict = field(default_factory=dict)
    warnings: list = field(default_factory=list)


def value(shader, key, default):
    port = shader.GetInput(key)
    result = port.Get() if port else None
    return default if result is None else result


def shader_source(port):
    connection = port.GetConnectedSource() if port else None
    if not connection:
        return None, None
    return UsdShade.Shader(connection[0].GetPrim()), str(connection[1])


def texture_input(shader, key, root, warnings):
    tex, channel = shader_source(shader.GetInput(key))
    if not tex:
        return None
    try:
        if tex.GetIdAttr().Get() != 'UsdUVTexture':
            raise ValueError('unsupported shader connection')
        file = tex.GetInput('file').GetAttr()
        asset_path = file.Get().path
        # Resolve relative to the layer that authored this value, even if the
        # texture has yet to be downloaded by the plan phase.
        layer = next(spec.layer for spec in file.GetPropertyStack() if spec.HasDefaultValue())
        path = (Path(layer.realPath).parent / asset_path).resolve()
        if Path(asset_path).is_absolute() or ':' in asset_path or not path.is_relative_to(root):
            raise RuntimeError('Texture escapes verified package.')
        if path.suffix.lower() not in ('.png', '.jpg', '.jpeg', '.tga', '.tif', '.tiff', '.webp', '.bmp') or '<' in asset_path:
            raise ValueError('unsupported image type or texture pattern')
        uv, scale, rotation, trans = 'st', (1., 1.), 0., (0., 0.)
        node, _ = shader_source(tex.GetInput('st'))
        if node and node.GetIdAttr().Get() == 'UsdTransform2d':
            scale = tuple(value(node, 'scale', (1., 1.)))
            rotation = float(value(node, 'rotation', 0.))
            trans = tuple(value(node, 'translation', (0., 0.)))
            node, _ = shader_source(node.GetInput('in'))
        if node:
            if node.GetIdAttr().Get() != 'UsdPrimvarReader_float2':
                raise ValueError('unsupported texture coordinate network')
            uv = str(value(node, 'varname', 'st'))
            reader_input = node.GetInput('varname')
            if reader_input and reader_input.HasConnectedSource():
                source, name, _ = reader_input.GetConnectedSource()
                forwarded = source.GetInput(name)
                if forwarded and forwarded.Get() is not None:
                    uv = str(forwarded.Get())
        wrap = tuple(str(value(tex, 'wrap' + axis, 'repeat')) for axis in ('S', 'T'))
        if any(mode not in ('repeat', 'clamp', 'mirror', 'useMetadata') for mode in wrap):
            warnings.append(key + ': unsupported wrap mode')
        normal = key == 'normal'
        for name, default, expected in [('scale', (1.,)*4, (2.,)*3 if normal else (1.,)*3),
                                        ('bias', (0.,)*4, (-1.,)*3 if normal else (0.,)*3)]:
            port = tex.GetInput(name)
            if port and tuple(value(tex, name, default))[:3] != expected:
                warnings.append(key + ': custom texture ' + name)
        return Texture(str(path.relative_to(root)), channel, uv, scale, rotation, trans, wrap,
                       str(value(tex, 'sourceColorSpace', 'auto')))
    except (ValueError, AttributeError, StopIteration) as exc:
        warnings.append(f'{key}: {exc}')
        return None


def read_surface(mat, root):
    if not mat:
        return Surface('Display color', color=(1.,)*3, display=True)
    name = mat.GetPrim().GetName()
    shader = mat.ComputeSurfaceSource()[0]
    if not shader or shader.GetIdAttr().Get() != 'UsdPreviewSurface':
        return Surface(name, color=(1.,)*3, display=True, warnings=['Unsupported surface shader'])
    s = Surface(name)
    s.color = tuple(value(shader, 'diffuseColor', s.color))
    s.emissive = tuple(value(shader, 'emissiveColor', s.emissive))
    for prop, key in [('opacity','opacity'), ('metal','metallic'), ('rough','roughness'), ('ior','ior'),
                      ('cutoff','opacityThreshold'), ('coat','clearcoat'), ('coat_rough','clearcoatRoughness')]:
        setattr(s, prop, float(value(shader, key, getattr(s, prop))))
    for key in TEXTURE_CHANNELS:
        tex = texture_input(shader, key, root, s.warnings)
        if tex:
            s.maps[key] = tex
    if value(shader, 'useSpecularWorkflow', 0):
        s.warnings.append('Specular workflow approximated with metallic-roughness')
    for key in ('displacement','ior','clearcoat','clearcoatRoughness'):
        port = shader.GetInput(key)
        if port and port.HasConnectedSource():
            s.warnings.append(key + ': unsupported shader connection')
    # The universal fallback in SimReady describes the glass as opaque. Its
    # OmniGlass inputs additionally author real cutout, tint and refraction.
    mdl = mat.ComputeSurfaceSource('mdl')[0]
    if mdl and str(mdl.GetIdAttr().Get()) == 'mdl:OmniGlass':
        s.glass = True
        s.color = tuple(value(mdl,'glass_color',s.color))
        s.opacity = float(value(mdl,'cutout_opacity',s.opacity))
        s.ior = float(value(mdl,'glass_ior',s.ior))
        s.rough = float(value(mdl,'frosting_roughness',s.rough))
    return s


class Materials:
    def __init__(self, root):
        self.root = root
        self.by_prim = {}
        self.surfaces = []
        self.warnings = set()
        self.authored = False

    def index(self, prim):
        material = UsdShade.MaterialBindingAPI(prim).ComputeBoundMaterial()[0]
        path = str(material.GetPath()) if material else ''
        if path not in self.by_prim:
            surface = read_surface(material, self.root)
            # USD instances may bind distinct prim paths to identical shaders.
            # Check the composed values too, since instance overrides are valid.
            if surface not in self.surfaces:
                self.surfaces.append(surface)
                self.warnings.update(f'{surface.name}: {w}' for w in surface.warnings)
            self.by_prim[path] = self.surfaces.index(surface)
        return self.by_prim[path]

    def face_indices(self, prim, count):
        result = np.full(count, -1, dtype=np.int32)
        for subset in UsdShade.MaterialBindingAPI(prim).GetMaterialBindSubsets():
            faces = np.asarray(subset.GetIndicesAttr().Get(), dtype=np.intp)
            if len(faces):
                if faces.min() < 0 or faces.max() >= count or np.any(result[faces] >= 0):
                    raise ValueError('Invalid USD material face subset.')
                result[faces] = self.index(subset.GetPrim())
        if np.any(result < 0):
            result[result < 0] = self.index(prim)
        return result

    def plan(self):
        # Shared paths take their highest priority across all bound surfaces.
        # Sort peers by path so traversal and download order cannot affect the GLB.
        priority = {}
        for rank, key in enumerate(TEXTURE_CHANNELS):
            for surface in self.surfaces:
                if key in surface.maps:
                    priority.setdefault(surface.maps[key].path, rank)
        return {'textures': sorted(priority, key=lambda path: (priority[path], path)),
                'materials': [s.name for s in self.surfaces], 'warnings': sorted(self.warnings)}

    def omit_textures(self, paths):
        """Drop only explicitly budgeted-out maps, keeping authored scalar inputs."""
        omitted = set(paths)
        if not omitted.issubset(self.plan()['textures']):
            raise ValueError('Unplanned texture omission in material preview.')
        channels = set()
        for surface in self.surfaces:
            for channel, texture in list(surface.maps.items()):
                if texture.path in omitted:
                    channels.add(channel)
                    del surface.maps[channel]
        self.warnings.add(f'Preview texture transfer limit omitted {len(omitted)} '
                          f'{"image" if len(omitted) == 1 else "images"} ({", ".join(sorted(channels))})')
