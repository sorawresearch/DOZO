import { lazy, Suspense, type ComponentProps } from "react";

const MediaPlayer = lazy(() => import("./MediaPlayer"));

/** Load playback controls only when a recording is actually displayed. */
export function VideoPlayer(props: ComponentProps<typeof MediaPlayer>) {
  return <Suspense fallback={<div className={`dozo-player ${props.className ?? ""}`} role="status">Opening replay…</div>}>
    <MediaPlayer {...props} />
  </Suspense>;
}
