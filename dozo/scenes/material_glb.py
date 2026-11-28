"""Encode the studio's self-contained, material-bearing glTF view of a USD asset."""
import io
import json
import struct
import warnings
from collections import defaultdict

import numpy as np
from PIL import Image
from pxr import UsdGeom


def face_corners(sizes, reverse):
    """Return face and face-corner indexes for each triangle after fan triangulation."""
    counts = sizes - 2
    starts = np.repeat(np.cumsum(sizes) - sizes, counts)
    edge = starts + 1 + np.arange(counts.sum()) - np.repeat(np.cumsum(counts) - counts, counts)
    tris = np.column_stack((starts, edge, edge + 1))
    return np.repeat(np.arange(len(sizes)), counts), tris[:, ::-1] if reverse else tris


def expanded(values, interpolation, sizes, vertex_indices):
    """USD interpolation identifies values per mesh, face, point, or face corner."""
    data = np.asarray(values, dtype=np.float32)
    if interpolation == 'constant' and len(data) == 1:
        return np.repeat(data, len(vertex_indices), axis=0)
    if interpolation in ('vertex', 'varying') and len(data) > vertex_indices.max():
        return data[vertex_indices]
    if interpolation == 'uniform' and len(data) == len(sizes):
        return np.repeat(data, sizes, axis=0)
    if interpolation == 'faceVarying' and len(data) == len(vertex_indices):
        return data
    raise ValueError('Invalid USD primvar or normal interpolation.')


def attribute(prim, name, sizes, indices):
    uv = UsdGeom.PrimvarsAPI(prim).FindPrimvarWithInheritance(name)
    if not uv or not uv.GetAttr().HasAuthoredValueOpinion():
        return None
    return expanded(uv.ComputeFlattened(), uv.GetInterpolation(), sizes, indices)


def gltf_uv(uv, mapping):
    _, scale, angle, translation = mapping
    rad = np.deg2rad(angle)
    c, s = np.cos(rad), np.sin(rad)
    transformed = (uv * scale) @ np.array([[c,s],[-s,c]]) + translation
    transformed[:,1] = 1 - transformed[:,1]  # USD images have a lower-left origin.
    return transformed

def geometric_normals(triangles):
    n = np.cross(triangles[:,1] - triangles[:,0], triangles[:,2] - triangles[:,0])
    lengths = np.linalg.norm(n,axis=1,keepdims=True)
    n /= np.maximum(lengths,1e-12)
    n[lengths[:,0] < 1e-12] = (0.,1.,0.)
    return np.repeat(n,3,axis=0)


def tangent_frames(rows, uv_set):
    """UV derivatives per triangle. Keep opposite-handed charts on separate vertices."""
    triangles = rows.reshape(-1,3,rows.shape[1])
    edges = triangles[:,1:,:3] - triangles[:,:1,:3]
    column = 6 + 2*uv_set
    uv = triangles[:,1:,column:column+2] - triangles[:,:1,column:column+2]
    det = uv[:,0,0]*uv[:,1,1] - uv[:,0,1]*uv[:,1,0]
    reciprocal = np.divide(1.,det,out=np.zeros_like(det),where=np.abs(det)>1e-12)
    t = (edges[:,0]*uv[:,1,1,None] - edges[:,1]*uv[:,0,1,None]) * reciprocal[:,None]
    b = (edges[:,1]*uv[:,0,0,None] - edges[:,0]*uv[:,1,0,None]) * reciprocal[:,None]
    winding = np.sum(np.cross(triangles[:,:,3:6],t[:,None,:]) * b[:,None,:], axis=2)
    sign = np.where(winding < 0., -1., 1.).astype('<f4').reshape(-1,1)
    area = np.linalg.norm(np.cross(edges[:,0],edges[:,1]),axis=1,keepdims=True)
    return np.repeat(t*area,3,axis=0), sign


def indexed_tangents(vertices, inverse, triangle_tangents):
    normal = vertices[:,3:6]
    t = np.zeros_like(normal)
    np.add.at(t,inverse,triangle_tangents)
    t -= normal * np.sum(normal*t,axis=1,keepdims=True)
    lengths = np.linalg.norm(t,axis=1,keepdims=True)
    t /= np.maximum(lengths,1e-12)
    # Degenerate UVs still need a unit orthogonal glTF tangent.
    invalid = lengths[:,0] < 1e-12
    if invalid.any():
        n = normal[invalid]
        axis = np.eye(3)[np.argmin(abs(n),axis=1)]
        rebuilt = np.cross(axis,n)
        t[invalid] = rebuilt / np.linalg.norm(rebuilt,axis=1,keepdims=True)
    return np.column_stack((t,vertices[:,-1]))


class MaterialGlb:
    def __init__(self, materials, edge):
        self.library = materials
        self.edge = edge
        self.data = bytearray()
        self.images = {}
        self.textures = {}
        self.groups = defaultdict(list)
        self.doc = {'asset':{'version':'2.0','generator':'DOZO'}, 'scene':0,
                    'scenes':[{'nodes':[0]}], 'nodes':[{'mesh':0}], 'meshes':[{'primitives':[]}],
                    'buffers':[{}], 'bufferViews':[], 'accessors':[], 'materials':[]}

    def append(self, key, obj):
        array = self.doc.setdefault(key, [])
        array.append(obj)
        return len(array) - 1

    def view(self, contents, target=None):
        self.data.extend(b'\x00' * (-len(self.data) % 4))
        info = dict(buffer=0, byteOffset=len(self.data), byteLength=len(contents))
        if target:
            info['target'] = target
        self.data.extend(contents)
        return self.append('bufferViews', info)

    def accessor(self, data, dtype='<f4', positions=False):
        array = np.ascontiguousarray(data, dtype=dtype)
        columns = array.shape[1] if array.ndim == 2 else 1
        info = {'bufferView':self.view(array.tobytes(), 34962 if columns > 1 else 34963),
                'componentType':{'<f4':5126,'<u2':5123,'<u4':5125}[dtype],
                'count':len(array), 'type':'SCALAR' if columns == 1 else 'VEC'+str(columns)}
        if positions:
            info.update(min=array.min(axis=0).tolist(),max=array.max(axis=0).tolist())
        return self.append('accessors', info)

    def pixels(self, tex, color=False):
        with warnings.catch_warnings():
            warnings.simplefilter('error', Image.DecompressionBombWarning)
            with Image.open(self.library.root / tex.path) as source:
                source.thumbnail((self.edge, self.edge), Image.Resampling.LANCZOS)
                image = source.convert('RGBA')
        if color and tex.space.lower() in ('raw', 'linear'):
            x = np.arange(256, dtype=float)/255.
            lut = np.rint(255*np.where(x <= .0031308, 12.92*x, 1.055*x**(1/2.4)-.055)).astype(int).tolist()
            image = image.point(lut * 3 + list(range(256)))
        return image

    def image_texture(self, key, make_pixels, basis, uv_sets):
        if key not in self.images:
            pixels = make_pixels()
            stream = io.BytesIO()
            pixels.save(stream,format='PNG',compress_level=4)
            self.images[key] = self.append('images',{'mimeType':'image/png',
                   'name':key[1], 'bufferView':self.view(stream.getvalue())})
        key_wrap = self.images[key], basis.wrap
        if key_wrap not in self.textures:
            wraps = {'clamp':33071,'mirror':33648,'repeat':10497,'useMetadata':10497}
            sampler = {k:wraps.get(v,10497) for k,v in zip(('wrapS','wrapT'),basis.wrap)}
            samplers = self.doc.setdefault('samplers',[])
            if sampler not in samplers:
                samplers.append(sampler)
            self.textures[key_wrap] = self.append('textures',{'source':self.images[key],'sampler':samplers.index(sampler)})
        if basis.mapping not in uv_sets:
            uv_sets.append(basis.mapping)
        return {'index':self.textures[key_wrap], 'texCoord':uv_sets.index(basis.mapping)}

    def extension(self, mat, name, fields):
        mat.setdefault('extensions',{})[name] = fields
        used = self.doc.setdefault('extensionsUsed',[])
        if name not in used:
            used.append(name)

    def material(self, s):
        """glTF color textures are sRGB; normal/metal/roughness maps remain linear."""
        maps, uv_sets = s.maps, []
        base, alpha = maps.get('diffuseColor'), maps.get('opacity')
        metal, rough = maps.get('metallic'), maps.get('roughness')
        normal, emissive, occ = maps.get('normal'), maps.get('emissiveColor'), maps.get('occlusion')
        pbr = {'baseColorFactor':[*([1,1,1] if base else s.color), 1 if alpha else s.opacity],
               'metallicFactor':1 if metal else s.metal, 'roughnessFactor':1 if rough else s.rough}
        mat = {'name':s.name,'pbrMetallicRoughness':pbr,'doubleSided':True}

        def same_uv(first, second, label):
            if first and second and (first.mapping != second.mapping or first.wrap != second.wrap):
                self.library.warnings.add(f'{s.name}: {label} use different coordinates')
                return False
            return True

        def packed_color():
            im = self.pixels(base, True) if base else None
            if alpha and same_uv(base,alpha,'base color and opacity'):
                a = self.pixels(alpha).getchannel(scalar_channel(alpha))
                im = im if im else Image.new('RGBA',a.size,(255,255,255,255))
                im.putalpha(a.resize(im.size) if a.size != im.size else a)
            return im

        def scalar_channel(tex):
            if tex.channel not in ('r','g','b','a'):
                self.library.warnings.add(f'{s.name}: {tex.channel} sampled as red')
                return 'R'
            return tex.channel.upper()

        def packed_mr():
            r = self.pixels(rough).getchannel(scalar_channel(rough)) if rough else None
            m = self.pixels(metal).getchannel(scalar_channel(metal)) if metal and same_uv(rough,metal,'roughness and metal') else None
            size = (r if r is not None else m).size
            return Image.merge('RGB', (Image.new('L',size,255), r if r is not None else Image.new('L',size,255),
                                       m.resize(size) if m is not None else Image.new('L',size,255)))

        def source(tex, color=False):
            return self.image_texture(('source',tex.path,color,tex.space),lambda:self.pixels(tex,color).convert('RGB'),
                                      tex,uv_sets)

        if base or alpha:
            basis = base or alpha
            key = ('base',basis.path,(base.space if base else None),alpha.path if alpha else None,
                   alpha.channel if alpha else None)
            mat['pbrMetallicRoughness']['baseColorTexture'] = self.image_texture(key, packed_color, basis, uv_sets)
        if rough or metal:
            if rough and metal and rough.path == metal.path and rough.channel == 'g' and metal.channel == 'b' and same_uv(rough,metal,'roughness and metal'):
                pbr['metallicRoughnessTexture'] = source(rough)
            else:
                basis = rough or metal
                key = ('mr',basis.path,rough.path if rough else None,rough.channel if rough else None,
                       metal.path if metal else None, metal.channel if metal else None)
                pbr['metallicRoughnessTexture'] = self.image_texture(key,packed_mr,basis,uv_sets)
        if normal:
            mat['normalTexture'] = source(normal)
        if emissive:
            mat['emissiveTexture'] = source(emissive,True)
        if emissive or any(s.emissive):
            mat['emissiveFactor'] = [1,1,1] if emissive else list(s.emissive)
        if occ:
            if occ.channel == 'r':
                mat['occlusionTexture'] = source(occ)
            else:
                mat['occlusionTexture'] = self.image_texture(('occlusion',occ.path,occ.channel),
                        lambda:self.pixels(occ).getchannel(scalar_channel(occ)).convert('RGB'),occ,uv_sets)
        if s.cutoff > 0:
            mat.update(alphaMode='MASK',alphaCutoff=s.cutoff)
        elif alpha or s.opacity < 1:
            mat['alphaMode'] = 'BLEND'
        if s.ior != 1.5 and s.ior >= 1:
            self.extension(mat,'KHR_materials_ior',{'ior':s.ior})
        if s.glass:
            self.extension(mat,'KHR_materials_transmission',{'transmissionFactor':1.})
        if s.coat:
            self.extension(mat,'KHR_materials_clearcoat',{'clearcoatFactor':s.coat,
                                                         'clearcoatRoughnessFactor':s.coat_rough})
        return mat, uv_sets

    def write(self, path, meshes, pivot, up):
        uv_sets = []
        for surf in self.library.surfaces:
            mat, mapping = self.material(surf)
            uv_sets.append(mapping)
            self.doc['materials'].append(mat)
        for mesh, world, sizes, indices, reverse, matrix, bindings in meshes:
            faces, corners = face_corners(sizes, reverse)
            positions = (world - pivot)[:,[0,2,1]] * [1,1,-1]
            prim = mesh.GetPrim()
            vertex_normals = attribute(prim,'normals',sizes,indices)
            if vertex_normals is None and mesh.GetNormalsAttr().HasAuthoredValueOpinion():
                vertex_normals = expanded(mesh.GetNormalsAttr().Get(),mesh.GetNormalsInterpolation(),sizes,indices)
            if vertex_normals is not None:
                # Row-vector local-to-world transforms require the inverse transpose.
                vertex_normals = vertex_normals @ np.linalg.pinv(matrix[:3,:3]).T
                if up == 'Z':
                    vertex_normals = vertex_normals[:,[0,2,1]] * [1,1,-1]
                vertex_normals /= np.maximum(np.linalg.norm(vertex_normals,axis=1,keepdims=True),1e-12)
            for material in np.unique(bindings):
                tri = corners[bindings[faces] == material]
                pos = positions[indices[tri]]
                if vertex_normals is None:
                    normals = geometric_normals(pos)
                else:
                    normals = vertex_normals[tri.reshape(-1)]
                    # Real publisher meshes may contain individual zero normals.
                    bad = np.linalg.norm(normals,axis=1) < .999
                    if bad.any():
                        normals[bad] = geometric_normals(pos)[bad]
                attrs = [pos.reshape(-1,3), normals]
                for mapping in uv_sets[material]:
                    uv = attribute(prim,mapping[0],sizes,indices)
                    if uv is None:
                        self.library.warnings.add(f'{self.library.surfaces[material].name}: missing UV set {mapping[0]}')
                        attrs.append(np.zeros((len(normals),2)))
                    else:
                        attrs.append(gltf_uv(uv[tri.reshape(-1)],mapping))
                if self.library.surfaces[material].display:
                    color = attribute(prim,'displayColor',sizes,indices)
                    if color is None:
                        self.library.warnings.add('Missing source surface and display color')
                        color = np.full((len(normals),3), .6)
                    else:
                        color = color[tri.reshape(-1)]
                        self.library.authored = True
                    attrs.append(color)
                else:
                    self.library.authored = True
                self.groups[int(material)].append(np.ascontiguousarray(np.column_stack(attrs),dtype='<f4'))
        for i, chunks in sorted(self.groups.items()):
            rows = np.concatenate(chunks)
            if not np.isfinite(rows).all():
                raise ValueError('Non-finite mesh attribute in material preview.')
            # Split vertices exactly at UV seams and normal/material discontinuities.
            # One indexed primitive per material keeps draw calls bounded across instances.
            tangent_info = self.doc['materials'][i].get('normalTexture')
            if tangent_info:
                tangent_vectors, handedness = tangent_frames(rows,tangent_info['texCoord'])
                rows = np.column_stack((rows,handedness))
            unique = rows.view((np.void,rows.dtype.itemsize * rows.shape[1])).reshape(-1)
            _, first, inverse = np.unique(unique,return_index=True,return_inverse=True)
            inverse = inverse.reshape(-1)
            vertices = rows[first]
            attr = {'POSITION':self.accessor(vertices[:,:3],positions=True),'NORMAL':self.accessor(vertices[:,3:6])}
            if tangent_info:
                attr['TANGENT'] = self.accessor(indexed_tangents(vertices,inverse,tangent_vectors))
            column = 6
            for n in range(len(uv_sets[i])):
                attr['TEXCOORD_'+str(n)] = self.accessor(vertices[:,column:column+2])
                column += 2
            if self.library.surfaces[i].display:
                attr['COLOR_0'] = self.accessor(vertices[:,column:column+3])
            self.doc['meshes'][0]['primitives'].append({'attributes':attr,'material':i,
                'indices':self.accessor(inverse.reshape(-1), '<u2' if len(vertices)<=65535 else '<u4')})
        appearance = {'status':('partial' if self.library.warnings else 'authored') if self.library.authored else 'fallback',
                      'warnings':sorted(self.library.warnings), 'materialCount':len(self.doc['materials']),
                      'imageCount':len(self.images)}
        self.doc['scenes'][0]['extras'] = {'appearance':appearance}
        self.doc['buffers'][0]['byteLength'] = len(self.data)
        self.data.extend(b'\x00' * (-len(self.data) % 4))
        header = json.dumps(self.doc,separators=(',',':'),allow_nan=False).encode()
        header += b' ' * (-len(header)%4)
        with open(path,'wb') as out:
            out.write(struct.pack('<4sII',b'glTF',2,28+len(header)+len(self.data)))
            out.write(struct.pack('<I4s',len(header),b'JSON')); out.write(header)
            out.write(struct.pack('<I4s',len(self.data),b'BIN\x00')); out.write(self.data)
        return appearance
