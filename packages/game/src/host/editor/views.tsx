import { Button } from "open-design-ui/button";
import type { SuperAgentArtifact } from "../../../../../shared/super-agent";
import { useGameHost } from "../context";
import { externalPage } from "./preview";

export function CodeViewer({ content }: { content: string }) {
  return <pre className="om-design-code-pre"><code>{content}</code></pre>;
}

type Project = {
  projectId?: string;
  onNotify?: (message: string, tone?: "info" | "error") => void;
};

function ProjectLink({ kind, projectId, onNotify }: Project & { kind: "motion" | "design" }) {
  const { route, signal, i18n } = useGameHost();
  const { t } = i18n.useI18n();
  if (!projectId) return <span role="status">{t("Preview unavailable")}</span>;
  const open = () => {
    void route.openProject(kind, projectId).catch(() => {
      if (!signal.aborted) onNotify?.(t("Could not open project"), "error");
    });
  };
  return (
    <Button type="button" onClick={open}>
      {kind === "motion" ? t("Open in Motion Studio") : t("Open in Design Studio")}
    </Button>
  );
}

export function DesignProjectEditor(props: Project) {
  return <ProjectLink {...props} kind="design" />;
}

export function MotionProjectArtifactView({ artifact, onNotify }: Pick<Project, "onNotify"> & { artifact: SuperAgentArtifact }) {
  return <ProjectLink kind="motion" projectId={artifact.projectId} onNotify={onNotify} />;
}

export function WebBrowser({ url }: { url: string }) {
  const { t } = useGameHost().i18n.useI18n();
  const href = externalPage(url);
  return href
    ? <a className="ui-text-link" href={href} target="_blank" rel="noopener noreferrer">{t("Open external")}</a>
    : <span role="status">{t("Preview unavailable")}</span>;
}

export function ScaledPreviewThumb({ title }: { title: string }) {
  const { t } = useGameHost().i18n.useI18n();
  return <span aria-label={title}>{t("Preview unavailable")}</span>;
}
