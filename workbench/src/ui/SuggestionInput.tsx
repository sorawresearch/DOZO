import type { InputHTMLAttributes } from "react";
import { useCombobox } from "downshift";
import "./controls.css";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "onChange" | "value" | "list"> & {
  value: string;
  onValueChange: (value: string) => void;
  suggestions: string[];
  "aria-label": string;
};

/** Operators can reuse a known annotation or folder, or enter an entirely new name. */
export function SuggestionInput({ value, onValueChange, suggestions, onFocus, ...input }: Props) {
  const query = value.trim().toLowerCase();
  const items = suggestions.filter((item) => item.toLowerCase().includes(query));
  const { getInputProps, getMenuProps, getItemProps, highlightedIndex, isOpen, openMenu } = useCombobox({
    items, inputValue: value, onInputValueChange: ({ inputValue }) => onValueChange(inputValue),
    itemToString: (item) => item ?? "",
  });
  return <span className="dozo-suggest-input">
    <input {...getInputProps({ ...input, "aria-labelledby": undefined, onFocus: (event) => { openMenu(); onFocus?.(event); } })} />
    <span {...getMenuProps({ "aria-label": input["aria-label"] + " suggestions", "aria-labelledby": undefined })}
      className="dozo-suggestions" hidden={!isOpen || !items.length}>
      {isOpen && items.map((item, index) => (
        <span key={item} {...getItemProps({ item, index })} className="dozo-select-item"
          data-highlighted={index === highlightedIndex ? true : undefined}>{item}</span>
      ))}
    </span>
  </span>;
}
