import { Children, isValidElement, useState, type ReactNode, type AriaAttributes } from "react";
import * as Menu from "@radix-ui/react-select";
import { Icon } from "./Icon";
import "./controls.css";

type OptionProps = { value?: string | number; disabled?: boolean; children?: ReactNode };
type SelectProps = AriaAttributes & {
  id?: string;
  className?: string;
  value?: string | number;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  children: ReactNode;
};

/** JSX option descriptors keep labels and IDs together. Only the themed listbox is presented. */
export function Select({ id, className = "", value, onValueChange, disabled, children, ...aria }: SelectProps) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const [portal, setPortal] = useState<Element | null>(null);
  const items = Children.toArray(children).flatMap((node) => {
    if (!isValidElement<OptionProps>(node) || node.type !== "option") return [];
    const label = Children.toArray(node.props.children).join("");
    return [{ value: String(node.props.value ?? label), label, disabled: node.props.disabled }];
  });
  // The menu renders in a portal, so it cannot inherit the trigger's size: both carry the same data-size.
  const size = /(^|\s)input(\s|$)/.test(className) ? "form" : "compact";
  const selected = items.find((item) => item.value === String(value ?? "")) ?? items[0];
  // Radix reserves an empty value for its placeholder. Prefix every real key so that
  // “All”/“None” remain selectable without colliding with any user-supplied value.
  return (
    <Menu.Root value={selected ? ":" + selected.value : ""} onValueChange={(key) => onValueChange(key.slice(1))}
      onOpenChange={open => {
        // Keep nested choices inside the current disclosure, dialog or fullscreen surface.
        if (open && trigger) setPortal(trigger.closest("dialog[open], [data-select-root]") ?? trigger.ownerDocument.fullscreenElement ?? trigger.ownerDocument.body);
      }} disabled={disabled || !items.length}>
      <Menu.Trigger ref={setTrigger} id={id} type="button" value={selected?.value ?? ""} {...aria} data-size={size} className={`dozo-select ${className}`.trim()}>
        <span className="dozo-select-text">{selected?.label ?? "No options"}</span>
        <Menu.Icon asChild><Icon className="dozo-select-arrow" name="down" size={13} /></Menu.Icon>
      </Menu.Trigger>
      <Menu.Portal container={portal}>
        <Menu.Content position="popper" sideOffset={4} collisionPadding={8} data-size={size} className="dozo-select-menu">
          <Menu.ScrollUpButton className="dozo-select-scroll"><Icon name="up" size={14} /></Menu.ScrollUpButton>
          <Menu.Viewport className="dozo-select-items">
            {items.map((item) => (
              <Menu.Item key={item.value} value={":" + item.value} data-value={item.value}
                textValue={item.label} disabled={item.disabled} className="dozo-select-item">
                <Menu.ItemText>{item.label}</Menu.ItemText>
                <Menu.ItemIndicator><Icon name="check" size={14} /></Menu.ItemIndicator>
              </Menu.Item>
            ))}
          </Menu.Viewport>
          <Menu.ScrollDownButton className="dozo-select-scroll"><Icon name="down" size={14} /></Menu.ScrollDownButton>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
