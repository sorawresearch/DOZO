import type { ComponentPropsWithRef } from "react";
import {
  MediaController, MediaControlBar, MediaPlayButton, MediaTimeRange, MediaTimeDisplay,
  MediaPlaybackRateButton, MediaFullscreenButton, MediaLoadingIndicator, MediaErrorDialog, MediaMuteButton,
} from "media-chrome/react";
import "./controls.css";

type Props = Omit<ComponentPropsWithRef<"video">, "controls"> & { linked?: boolean };

/** Keep the video ref and events available to experiment timelines and frame inspectors. */
export default function MediaPlayer({ className = "", linked = false, ...props }: Props) {
  return (
    <MediaController className={`dozo-player ${className}`.trim()} noHotkeys={linked} gesturesDisabled={linked} aria-label={(props["aria-label"] || "Experiment replay") + " player"}>
      <video slot="media" preload="none" playsInline {...props} />
      <MediaErrorDialog slot="dialog" />
      <MediaLoadingIndicator slot="centered-chrome" noAutohide />
      {!linked && <MediaControlBar>
        <MediaPlayButton />
        <MediaTimeRange />
        <MediaTimeDisplay showDuration />
        <MediaMuteButton />
        <MediaPlaybackRateButton />
        <MediaFullscreenButton />
      </MediaControlBar>}
    </MediaController>
  );
}
