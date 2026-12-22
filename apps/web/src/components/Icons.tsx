/**
 * The interface's icons: 20 px, one stroke weight, drawn in the text colour.
 * They always sit beside a label (or inside a control that has one), so they
 * are hidden from assistive technology.
 */
const PATHS = {
  overview: "M3 10.5h3.2l2-5.5 3.6 10 2-4.5H17",
  incidents: "M10 3.2 17.6 16.4H2.4ZM10 8.2v3.6M10 14v.1",
  channels: "M5.2 13.8V9a4.8 4.8 0 0 1 9.6 0v4.8l1.5 1.4H3.7ZM8.3 17.2h3.4",
  statusPages: "M3 4.5h14v11H3ZM3 8h14M6 12h5",
  settings: "M3 6h6M13 6h4M3 14h3M10 14h7M11 4v4M8 12v4",
  sun: "M10 6.8a3.2 3.2 0 1 0 0 6.4 3.2 3.2 0 0 0 0-6.4ZM10 2v1.6M10 16.4V18M2 10h1.6M16.4 10H18M4.3 4.3l1.2 1.2M14.5 14.5l1.2 1.2M15.7 4.3l-1.2 1.2M5.5 14.5l-1.2 1.2",
  moon: "M16.5 12.2A7 7 0 0 1 7.8 3.5a7 7 0 1 0 8.7 8.7Z",
  signOut: "M8 3.5H4v13h4M12.5 6.5 16 10l-3.5 3.5M16 10H8",
  back: "M12 4.5 6.5 10l5.5 5.5",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
