import { useSyncExternalStore } from "react";

// Match the navigation breakpoint in shell.css.
const phone = matchMedia("(max-width: 719px)");
function subscribe(change: () => void) {
  phone.addEventListener("change", change);
  return () => phone.removeEventListener("change", change);
}
export const usePhone = () => useSyncExternalStore(subscribe, () => phone.matches);
