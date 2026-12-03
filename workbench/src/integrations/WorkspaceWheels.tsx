import { submissionScope } from "../auth";
import { useState } from "react";
import { ActionDialog, Field } from "../access/ActionDialog";
import { sizeLabel } from "../access/api";
import { adaptersPath, change, type WheelSet } from "./api";

function encoded(file: File) {
  return new Promise<string>((resolve,reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(Error("Could not read " + file.name));
    reader.readAsDataURL(file);
  });
}

export function WorkspaceWheels({items,editable,limit,refresh}: {
  items: WheelSet[]; editable: boolean; limit: number; refresh: () => void;
}) {
  const [install, setInstall] = useState(false);
  const [remove, setRemove] = useState<WheelSet | null>(null);
  return <section aria-label="Workspace Python wheels">
    <h3>Workspace Python wheels</h3>
    {items.map(wheel => <div key={wheel.digest} className="int-row">
      <span><strong>{wheel.distribution} {wheel.version}</strong><small>{wheel.runtimes.join(", ")}</small></span>
      <code title={wheel.digest}>{wheel.digest.slice(0,12)}</code>
      {editable && <button className="btn sm" onClick={()=>setRemove(wheel)}>Remove wheel set</button>}
    </div>)}
    {editable && <button className="btn" onClick={()=>setInstall(true)}>Upload Python wheel</button>}
    {install && <ActionDialog title="Upload Python wheel" label="Install in workspace" close={()=>setInstall(false)}
      readOnly={!editable} submit={async form=>{
        const scope=submissionScope();
        const plugin=form.get("plugin") as File;
        const files=[plugin,...(form.getAll("dependency") as File[]).filter(f=>f.size)];
        if (!plugin?.size || files.length>32 || files.reduce((n,f)=>n+f.size,0)>limit)
          throw Error("Select a plugin and up to 31 dependency wheels within " + sizeLabel(limit) + ".");
        const payload=await Promise.all(files.map(async f=>({name:f.name,data:await encoded(f)})));
        if (submissionScope().some((v,i)=>v!==scope[i])) throw Error("The active workspace changed. Select the files again.");
        await change(adaptersPath+"/wheels",{files:payload,register_manifests:form.has("register")});
        refresh();
      }}>
      <Field label="Plugin wheel"><input type="file" accept=".whl" name="plugin" required /></Field>
      <Field label="Dependency wheels (optional)"><input type="file" accept=".whl" name="dependency" multiple /></Field>
      <label><input type="checkbox" name="register" defaultChecked /> Register included adapter manifests</label>
    </ActionDialog>}
    {remove && <ActionDialog title="Remove wheel set" label="Remove" close={()=>setRemove(null)} readOnly={!editable}
      submit={async()=>{await change(adaptersPath+"/wheels/"+remove.digest+"/delete",{digest:remove.digest}); refresh();}}>
      <p>{remove.distribution} {remove.version} · {remove.digest.slice(0,12)}</p>
    </ActionDialog>}
  </section>;
}
