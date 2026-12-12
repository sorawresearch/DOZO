// The DOZO mark: the letter D drawn as a robot arm reaching for a block.
// Source: design/prototype/Logo.dc.html and Mark.dc.html.
import "./mark.css";
const arm = "M24 82V22H48L72 40V60L52 78";
const joints =
  "M20.9 22a3.1 3.1 0 1 0 6.2 0a3.1 3.1 0 1 0-6.2 0M44.9 22a3.1 3.1 0 1 0 6.2 0a3.1 3.1 0 1 0-6.2 0" +
  "M68.9 40a3.1 3.1 0 1 0 6.2 0a3.1 3.1 0 1 0-6.2 0M68.9 60a3.1 3.1 0 1 0 6.2 0a3.1 3.1 0 1 0-6.2 0";

export function Mark({ size = 28, mono = false, title }: { size?: number; mono?: boolean; title?: string }) {
  return (
    <svg
      className="dozo-mark"
      width={size / 16 + "rem"}
      height={size / 16 + "rem"}
      viewBox="0 0 96 96"
      fill="none"
      {...(title ? { role: "img", "aria-label": title } : { "aria-hidden": true })}
    >
      <path d={arm} stroke="var(--text)" strokeWidth="11" strokeLinecap="round" strokeLinejoin="round" />
      <path d={joints} fill="var(--sidebar)" />
      <rect x="32.5" y="72.5" width="13" height="13" rx="3" fill={mono ? "var(--text)" : "var(--accent)"} />
    </svg>
  );
}
