"""Author the USD physics materials used by the Isaac runtime and stage inspection."""

from pxr import UsdPhysics, UsdShade


def materials(stage, defaults, surface):
    def define(path, dynamic, static, restitution):
        material = UsdShade.Material.Define(stage, path)
        api = UsdPhysics.MaterialAPI.Apply(material.GetPrim())
        api.CreateDynamicFrictionAttr(dynamic)
        api.CreateStaticFrictionAttr(static)
        api.CreateRestitutionAttr(restitution)
        return material

    default = define("/World/SceneContact", defaults[0], defaults[1], 0.)
    if not surface:
        return default, default
    mu = surface["sliding_friction"]
    support = define("/World/SupportContact", mu, mu, surface.get("restitution", 0.))
    return default, support


def bind_physics(prim, material):
    UsdShade.MaterialBindingAPI.Apply(prim).Bind(material, materialPurpose="physics")
