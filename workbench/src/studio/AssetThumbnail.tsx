import { useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "../ui";

/** A visible row can fetch its publisher image without inspecting every package on a page. */
export function AssetThumbnail({ src, className, icon = "spatial" }: {
  src?: string;
  className: string;
  icon?: IconName;
}) {
  const tile = src?.startsWith("/api/scenes/") ? src + (src.includes("?") ? "&tile=1" : "?tile=1") : src;
  const slot = useRef<HTMLSpanElement>(null);
  const [requested, request] = useState("");
  const [failed, fail] = useState("");
  useEffect(() => {
    if (!src || !slot.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        request(src);
        observer.disconnect();
      }
    });
    observer.observe(slot.current);
    return () => observer.disconnect();
  }, [src]);
  return (
    <span ref={slot} className={className} aria-hidden="true"
      title={src && failed === src ? "Publisher image unavailable" : undefined}>
      {src && src === requested && src !== failed
        ? <img src={tile} alt="" decoding="async" onError={() => fail(src)} />
        : <Icon name={icon} size={22} />}
    </span>
  );
}
