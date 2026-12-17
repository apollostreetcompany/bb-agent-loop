import { memo, useState, type SyntheticEvent } from "react";
import { experimental_Diff as Diff, experimental_SourceCode as SourceCode, Markdown } from "@get-bb/plugin-sdk/app";
import type { DecisionDetail, DecisionOption, VisualArtifact } from "../../lib/contract";
import { DotMatrix } from "../company/dot-matrix";
import { sameCopy } from "../shared/controls";
import { Icon } from "../ui/icon";
import { Frame, prepareFrame, safePreviewUrl, type CopyEditNotification, type PreviewThemeInput } from "./frame";
import "./artifact.css";

export function imageSource(value: string) {
  return safePreviewUrl(value) || /^data:image\/(?:png|webp|jpeg|gif|avif|svg\+xml);base64,[a-z0-9+/]+=*$/i.test(value);
}

function Picture({ image, thumbnail }: { image: Extract<VisualArtifact, { kind: "image" }>; thumbnail: boolean }) {
  const [failed, fail] = useState(false);
  if (failed || !imageSource(image.assetUrl)) {
    return <div className="al-preview-missing"><Icon name="ImageOff" className="al-icon" />{image.alt}</div>;
  }
  return <img className="al-image" alt={image.alt} title={image.caption} src={image.assetUrl} decoding="async"
    width={image.width} height={image.height} loading={thumbnail ? "lazy" : "eager"}
    referrerPolicy="no-referrer" onError={() => fail(true)} />;
}

// Presses on the player stay with the player, so playing or seeking never selects or picks an option.
const keepToPlayer = (event: SyntheticEvent) => event.stopPropagation();

function Film({ video, thumbnail }: { video: Extract<VisualArtifact, { kind: "video" }>; thumbnail: boolean }) {
  const [failed, fail] = useState(false);
  const poster = video.posterUrl && imageSource(video.posterUrl) ? video.posterUrl : undefined;
  const label = video.title || video.caption || "Video";
  if (thumbnail) {
    return <div className="al-video-thumb" data-testid="video-thumbnail">
      {poster && <img alt="" src={poster} decoding="async" loading="lazy" referrerPolicy="no-referrer" onError={() => fail(true)} />}
      <span className="al-video-mark" role="img" aria-label={label}><Icon name="Play" className="al-icon" /></span>
    </div>;
  }
  if (failed || !safePreviewUrl(video.url)) {
    return <div className="al-preview-missing"><Icon name="Video" className="al-icon" />Video unavailable</div>;
  }
  return <figure className="al-video" onClick={keepToPlayer} onPointerDown={keepToPlayer} onPointerUp={keepToPlayer}
    onKeyDown={keepToPlayer} onDoubleClick={keepToPlayer}>
    <video className="al-video-player" src={video.url} poster={poster} aria-label={label}
      controls playsInline preload="metadata" onError={() => fail(true)} />
    {video.caption && <figcaption>{video.caption}</figcaption>}
  </figure>;
}

function Metrics({ artifact }: { artifact: Extract<VisualArtifact, { kind: "cards" }> }) {
  const [first, ...others] = artifact.items;
  const numeric = /^[\d.%-]{1,6}[smhdk]?$/.test(first.value);
  return <div className="al-metrics" data-single={!others.length}>
    <div className="al-metric-hero" data-tone={first.tone}>
      <span>{first.label}</span>
      <strong>{numeric ? <DotMatrix height={50} value={first.value} /> : first.value}</strong>
      {first.detail && <small>{first.detail}</small>}
    </div>
    {others.length > 0 && <div className="al-metrics-list">{others.map((item, index) =>
      <div key={index} className="al-metric-item" data-tone={item.tone}>
        <i aria-hidden>{item.tone === "positive" ? "✓" : item.tone === "neutral" ? "" : "!"}</i>
        <span>{item.label}{item.detail && <small>{item.detail}</small>}</span><strong>{item.value}</strong>
      </div>)}</div>}
  </div>;
}

export function artifactTitle(artifact: VisualArtifact) {
  if (artifact.kind === "image") return artifact.caption || artifact.alt;
  return artifact.title?.trim();
}

export function keyFor(d: DecisionDetail, option?: DecisionOption | null) {
  return `${d.id}:${option?.id ?? "main"}`;
}

export function prewarm(d: DecisionDetail, projectTheme?: PreviewThemeInput | null) {
  const options = d.variant === "compare" ? d.options.slice(0, 3) : d.options.slice(0, 1);
  for (const option of options.length ? options : [null]) {
    const artifact = option?.preview ?? d.visualArtifact;
    if (artifact.kind === "image" && imageSource(artifact.assetUrl)) {
      const img = new Image();
      img.referrerPolicy = "no-referrer";
      img.src = artifact.assetUrl;
      void img.decode?.().catch(() => {});
    } else if (artifact.kind === "html") {
      prepareFrame(artifact, keyFor(d, option), projectTheme);
    }
  }
}

type PreviewProps = {
  artifact: VisualArtifact;
  cacheKey: string;
  title: string;
  thumbnail?: boolean;
  priority?: boolean;
  hideTitle?: boolean;
  editMode?: boolean;
  readOnly?: boolean;
  projectTheme?: PreviewThemeInput | null;
  copyResetKey?: number;
  onCopyEdit?: (edit: CopyEditNotification) => void;
  onCopyEditError?: (message: string) => void;
};
export const Artifact = memo(function Artifact({
  artifact, cacheKey, title, thumbnail = false, priority = false, hideTitle,
  editMode = false, readOnly = false, projectTheme, copyResetKey = 0, onCopyEdit, onCopyEditError,
}: PreviewProps) {
  const explicitTitle = artifactTitle(artifact);
  const accessibleTitle = explicitTitle || title;
  switch (artifact.kind) {
    case "preview_url":
    case "html": return <Frame artifact={artifact} title={accessibleTitle} cacheKey={cacheKey}
      thumbnail={thumbnail} priority={priority} editMode={editMode} readOnly={readOnly}
      projectTheme={projectTheme} copyResetKey={copyResetKey} onCopyEdit={onCopyEdit}
      onCopyEditError={onCopyEditError} />;
    case "image": return <Picture key={artifact.assetUrl} image={artifact} thumbnail={thumbnail} />;
    case "video": return <Film key={artifact.url} video={artifact} thumbnail={thumbnail} />;
    case "cards": return <Metrics artifact={artifact} />;
    case "diff":
    case "code":
    case "markdown": {
      const heading = !hideTitle && explicitTitle && !sameCopy(explicitTitle, title) ? explicitTitle : null;
      return <div className="al-document" data-format={artifact.kind}>
        {heading && <div className="al-document-title"><Icon name={artifact.kind === "diff" ? "GitCompare" : "FileText"} className="al-icon" />
          <span>{heading}</span></div>}
        <div className="al-document-body">{artifact.kind === "diff"
          ? <Diff patch={artifact.diff} path={artifact.filename || "changes.diff"} overflow="wrap" />
          : artifact.kind === "code"
            ? <SourceCode content={artifact.code} path={artifact.filename || `source.${artifact.language}`} overflow="wrap" />
            : <Markdown content={artifact.markdown} />}</div>
      </div>;
    }
  }
});
