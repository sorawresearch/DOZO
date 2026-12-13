"""Verify face-material assignment and texture coordinates in the actual binary GLB."""
import io
import json
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import unittest

try:
    import numpy as np
    from PIL import Image
    from pxr import Sdf, Usd, UsdGeom, UsdShade
    from dozo.scenes.inspect_usd import inspect
except ImportError:
    Usd = None


def unpack_glb(path):
    data = path.read_bytes()
    header_length = struct.unpack_from('<I', data, 12)[0]
    document = json.loads(data[20:20+header_length])
    binary = data[28+header_length:]
    def view(index):
        row = document['bufferViews'][index]
        offset = row['byteOffset']
        return binary[offset:offset+row['byteLength']]
    def values(index):
        accessor = document['accessors'][index]
        dtype = {5126:'<f4', 5123:'<u2', 5125:'<u4'}[accessor['componentType']]
        return np.frombuffer(view(accessor['bufferView']), dtype=dtype).reshape(accessor['count'],-1)
    return document, view, values


@unittest.skipUnless(Usd, 'Requires OpenUSD, NumPy and Pillow')
class MaterialPreviewTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.file = 'shape.usda'
        self.output = self.root / 'mesh.glb'
        self.stage = Usd.Stage.CreateNew(str(self.root / self.file))
        self.mesh = UsdGeom.Mesh.Define(self.stage,'/Panel')
        self.stage.SetDefaultPrim(self.mesh.GetPrim())
        UsdGeom.SetStageMetersPerUnit(self.stage,1.)
        UsdGeom.SetStageUpAxis(self.stage,UsdGeom.Tokens.z)
        self.mesh.CreatePointsAttr([(0,0,0),(2,0,0),(0,2,0),(3,3,0)])
        self.mesh.CreateFaceVertexCountsAttr([3,3,3])
        self.mesh.CreateFaceVertexIndicesAttr([0,1,2, 2,1,3, 1,2,0])
        self.mesh.CreateNormalsAttr([(0,0,1)])
        self.mesh.SetNormalsInterpolation('constant')

    def surface(self, name, color):
        material = UsdShade.Material.Define(self.stage,'/Panel/'+name)
        shader = UsdShade.Shader.Define(self.stage,'/Panel/'+name+'/PBR')
        shader.CreateIdAttr('UsdPreviewSurface')
        shader.CreateInput('diffuseColor',Sdf.ValueTypeNames.Color3f).Set(color)
        material.CreateSurfaceOutput().ConnectToSource(shader.ConnectableAPI(),'surface')
        return material, shader

    def test_bound_subsets_indexed_uv_seam_texture_and_tiling(self):
        red, _ = self.surface('Red',(0.7,0.01,0.02))
        textured, shader = self.surface('Textured',(0.,0.,0.))
        binding = UsdShade.MaterialBindingAPI.Apply(self.mesh.GetPrim())
        binding.Bind(textured)
        subset = binding.CreateMaterialBindSubset('redPanel',[2])
        UsdShade.MaterialBindingAPI.Apply(subset.GetPrim()).Bind(red)
        uv = UsdGeom.PrimvarsAPI(self.mesh).CreatePrimvar('st',Sdf.ValueTypeNames.TexCoord2fArray,'faceVarying')
        uv.Set([(0,0),(1,0),(0,1),(1,1),(.5,.5)])
        uv.SetIndices([0,1,2, 4,1,3, 1,2,0])
        texture = UsdShade.Shader.Define(self.stage,'/Panel/Textured/Image')
        texture.CreateIdAttr('UsdUVTexture')
        texture.CreateInput('file',Sdf.ValueTypeNames.Asset).Set(Sdf.AssetPath('tiles.png'))
        shader.GetInput('diffuseColor').ConnectToSource(texture.ConnectableAPI(),'rgb')
        transform = UsdShade.Shader.Define(self.stage,'/Panel/Textured/Uv')
        transform.CreateIdAttr('UsdTransform2d')
        transform.CreateInput('scale',Sdf.ValueTypeNames.Float2).Set((2,2))
        texture.CreateInput('st',Sdf.ValueTypeNames.Float2).ConnectToSource(transform.ConnectableAPI(),'result')
        self.stage.GetRootLayer().Save()

        # No image on disk during planning: only bound shader dependencies are declared.
        plan = inspect(self.root,self.file,self.output,20,20,material_plan=True)
        self.assertEqual(plan['textures'],['tiles.png'])
        Image.new('RGB',(16,8),(100,202,13)).save(self.root/'tiles.png')
        info = inspect(self.root,self.file,self.output,20,20,materials=True,max_texture_edge=8)
        doc, view, values = unpack_glb(self.output)
        self.assertEqual(info['appearance'],{'status':'authored','materialCount':2,'imageCount':1,'warnings':[]})
        self.assertEqual(doc['scenes'][0]['extras']['appearance'],info['appearance'])
        self.assertEqual(set(plan['materials']), {'Red','Textured'})
        by_name = {doc['materials'][prim['material']]['name']:prim for prim in doc['meshes'][0]['primitives']}
        self.assertEqual(doc['accessors'][by_name['Red']['indices']]['count'],3)
        surface = by_name['Textured']
        self.assertEqual(doc['accessors'][surface['attributes']['POSITION']]['count'],5)
        texcoords = values(surface['attributes']['TEXCOORD_0'])
        np.testing.assert_allclose(texcoords[values(surface['indices']).ravel()],
                                   [(0,1),(2,1),(0,-1),(1,0),(2,1),(2,-1)])
        normals = values(surface['attributes']['NORMAL'])
        np.testing.assert_allclose(normals, np.repeat([[0,1,0]],5,axis=0))
        with Image.open(io.BytesIO(view(doc['images'][0]['bufferView']))) as image:
            self.assertEqual((image.size,image.getpixel((0,0))[:3]),((8,4),(100,202,13)))

    def test_budget_omissions_keep_color_and_authored_scalars(self):
        mat, shader = self.surface('Paint', (.2,.4,.6))
        UsdShade.MaterialBindingAPI.Apply(self.mesh.GetPrim()).Bind(mat)
        UsdGeom.PrimvarsAPI(self.mesh).CreatePrimvar('st',Sdf.ValueTypeNames.TexCoord2fArray,'vertex').Set(
            [(0.,0.),(1.,0.),(0.,1.),(1.,1.)])
        kinds = Sdf.ValueTypeNames
        for key, kind, scalar, name, channel in [
                ('normal', kinds.Normal3f, (0.,0.,1.), 'a.png', 'rgb'),
                ('roughness', kinds.Float, .3, 'b.png', 'g'),
                ('metallic', kinds.Float, .8, 'b.png', 'b'),
                ('occlusion', kinds.Float, 1., 'z.png', 'r'),
                ('emissiveColor', kinds.Color3f, (.1,.2,.3), 'x.png', 'rgb'),
                ('opacity', kinds.Float, .7, 'y.png', 'r'),
                ('diffuseColor', kinds.Color3f, (.2,.4,.6), 'z.png', 'rgb')]:
            tex = UsdShade.Shader.Define(self.stage,'/Panel/Paint/'+key)
            tex.CreateIdAttr('UsdUVTexture')
            tex.CreateInput('file',kinds.Asset).Set(Sdf.AssetPath(name))
            port = shader.CreateInput(key, kind)
            port.Set(scalar)
            port.ConnectToSource(tex.ConnectableAPI(), channel)
        self.stage.GetRootLayer().Save()
        plan = inspect(self.root,self.file,self.output,20,20,material_plan=True)
        self.assertEqual(plan['textures'], ['z.png','y.png','x.png','a.png','b.png'])
        omitted = plan['textures'][1:]
        with self.assertRaisesRegex(ValueError, 'Unplanned'):
            inspect(self.root,self.file,self.output,20,20,materials=True,omitted_textures=['unbound.png'])
        with self.assertRaises(FileNotFoundError):
            inspect(self.root,self.file,self.output,20,20,materials=True,omitted_textures=omitted)
        Image.new('RGB',(2,2),(50,100,150)).save(self.root/'z.png')
        info = inspect(self.root,self.file,self.output,20,20,materials=True,omitted_textures=omitted)
        doc, _, _ = unpack_glb(self.output)
        appearance = doc['scenes'][0]['extras']['appearance']
        self.assertEqual(appearance, info['appearance'])
        self.assertEqual(appearance['status'], 'partial')
        self.assertIn('transfer limit omitted 4 images', appearance['warnings'][0])
        self.assertTrue(all('uri' not in image and image['name']=='z.png' for image in doc['images']))
        material = doc['materials'][0]
        pbr = material['pbrMetallicRoughness']
        self.assertIn('baseColorTexture', pbr)
        self.assertIn('occlusionTexture', material)
        self.assertNotIn('normalTexture', material)
        self.assertNotIn('TANGENT', doc['meshes'][0]['primitives'][0]['attributes'])
        self.assertNotIn('metallicRoughnessTexture', pbr)
        self.assertAlmostEqual(pbr['metallicFactor'], .8)
        self.assertAlmostEqual(pbr['roughnessFactor'], .3)
        np.testing.assert_allclose(pbr['baseColorFactor'], (1,1,1,.7))
        np.testing.assert_allclose(material['emissiveFactor'], (.1,.2,.3))
        self.assertEqual(material['alphaMode'], 'BLEND')

        # If no image fits, authored shader inputs still improve on bare geometry.
        info = inspect(self.root,self.file,self.output,20,20,materials=True,omitted_textures=plan['textures'])
        doc, _, _ = unpack_glb(self.output)
        self.assertEqual(info['appearance']['status'], 'partial')
        self.assertEqual(info['appearance']['imageCount'], 0)
        pbr = doc['materials'][0]['pbrMetallicRoughness']
        self.assertNotIn('baseColorTexture', pbr)
        np.testing.assert_allclose(pbr['baseColorFactor'], (.2,.4,.6,.7))

    def test_omniglass_uses_authored_tint_cutout_frosting_and_ior(self):
        mat, _ = self.surface('Glass',(.18,.18,.18))
        mdl = UsdShade.Shader.Define(self.stage,'/Panel/Glass/OmniGlass')
        mdl.CreateIdAttr('mdl:OmniGlass')
        mdl.CreateInput('cutout_opacity', Sdf.ValueTypeNames.Float).Set(.02)
        mdl.CreateInput('glass_color', Sdf.ValueTypeNames.Color3f).Set((.4,.5,.7))
        mdl.CreateInput('glass_ior', Sdf.ValueTypeNames.Float).Set(1.3)
        mdl.CreateInput('frosting_roughness', Sdf.ValueTypeNames.Float).Set(.01)
        mat.CreateSurfaceOutput('mdl').ConnectToSource(mdl.ConnectableAPI(),'out')
        UsdShade.MaterialBindingAPI.Apply(self.mesh.GetPrim()).Bind(mat)
        self.stage.GetRootLayer().Save()
        inspect(self.root,self.file,self.output,20,20,materials=True)
        doc, _, _ = unpack_glb(self.output)
        material = doc['materials'][0]
        self.assertEqual(material['alphaMode'],'BLEND')
        self.assertAlmostEqual(material['extensions']['KHR_materials_ior']['ior'],1.3)
        self.assertEqual(material['extensions']['KHR_materials_transmission']['transmissionFactor'],1)
        pbr = material['pbrMetallicRoughness']
        self.assertAlmostEqual(pbr['roughnessFactor'],.01)
        np.testing.assert_allclose(pbr['baseColorFactor'],(.4,.5,.7,.02))

    def test_normal_map_basis_is_unit_orthogonal_even_on_bad_publisher_normals(self):
        mat, shader = self.surface('Metal',(.4,.4,.4))
        UsdShade.MaterialBindingAPI.Apply(self.mesh.GetPrim()).Bind(mat)
        self.mesh.CreateNormalsAttr([(0.,0.,0.)])
        uv = UsdGeom.PrimvarsAPI(self.mesh)
        uv.CreatePrimvar('st',Sdf.ValueTypeNames.TexCoord2fArray,'vertex').Set(
            [(0.,0.),(1.,0.),(0.,1.),(0.,1.)])
        tex = UsdShade.Shader.Define(self.stage,'/Panel/Metal/Normal')
        tex.CreateIdAttr('UsdUVTexture')
        tex.CreateInput('file',Sdf.ValueTypeNames.Asset).Set(Sdf.AssetPath('n.png'))
        shader.CreateInput('normal',Sdf.ValueTypeNames.Normal3f).ConnectToSource(tex.ConnectableAPI(),'rgb')
        Image.new('RGB',(2,2),(128,128,255)).save(self.root/'n.png')
        self.stage.GetRootLayer().Save()
        inspect(self.root,self.file,self.output,30,20,materials=True)
        doc, _, values = unpack_glb(self.output)
        attrs = doc['meshes'][0]['primitives'][0]['attributes']
        n = values(attrs['NORMAL'])
        t = values(attrs['TANGENT'])
        np.testing.assert_allclose(np.linalg.norm(n,axis=1),1,atol=1e-5)
        np.testing.assert_allclose(np.linalg.norm(t[:,:3],axis=1),1,atol=1e-5)
        np.testing.assert_allclose(np.sum(n*t[:,:3],axis=1),0,atol=1e-5)
        np.testing.assert_allclose(np.abs(t[:,3]),1,atol=1e-5)

    def test_fallback_and_source_display_color_remain_distinguishable(self):
        self.stage.GetRootLayer().Save()
        info = inspect(self.root,self.file,self.output,20,20,materials=True)
        self.assertEqual(info['appearance']['status'],'fallback')
        self.mesh.CreateDisplayColorPrimvar('uniform').Set([(1.,0.,0.),(0.,.5,0.),(0.,0.,1.)])
        self.stage.GetRootLayer().Save()
        info = inspect(self.root,self.file,self.output,20,20,materials=True)
        self.assertEqual(info['appearance']['status'],'authored')
        doc, _, values = unpack_glb(self.output)
        colors = values(doc['meshes'][0]['primitives'][0]['attributes']['COLOR_0'])
        self.assertEqual({tuple(c) for c in colors},{(1.,0.,0.),(0.,.5,0.),(0.,0.,1.)})


if __name__ == '__main__':
    unittest.main()
