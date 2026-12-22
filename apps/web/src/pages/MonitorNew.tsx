/**
 * /monitors/new (§9.1). A first monitor also creates its project, so a new
 * account goes from sign-up to watching a URL in one form. Existing channels
 * start ticked: a monitor that tells no one should be a choice, not a slip.
 */
import { useState } from "react";
import { useNavigate } from "react-router";
import { useChannels, useCreateMonitor, useCreateProject, useProjects } from "../api/hooks.js";
import { LoadError, Loading, PageHeader, useToast } from "../components/Feedback.js";
import { SelectField, TextField } from "../components/Field.js";
import {
  EMPTY_FORM,
  MonitorForm,
  channelsPayload,
  settingsPayload,
  type MonitorFormState,
} from "../components/MonitorForm.js";
import { slugify } from "../lib/format.js";

const NEW_PROJECT = "__new__";

export function MonitorNewPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const projects = useProjects();
  const channels = useChannels();
  const createProject = useCreateProject();
  const createMonitor = useCreateMonitor();
  const [projectChoice, setProjectChoice] = useState<string | null>(null);
  const [projectName, setProjectName] = useState("My services");

  if (projects.isPending || channels.isPending) return <Loading what="the form" />;
  if (projects.isError)
    return <LoadError error={projects.error} onRetry={() => void projects.refetch()} />;
  if (channels.isError)
    return <LoadError error={channels.error} onRetry={() => void channels.refetch()} />;

  const chosen = projectChoice ?? projects.data[0]?.id ?? NEW_PROJECT;
  const creatingProject = chosen === NEW_PROJECT;
  const projectError =
    creatingProject && slugify(projectName) === ""
      ? "Name the project, such as “Shop”."
      : undefined;

  const submit = async (form: MonitorFormState) => {
    if (projectError !== undefined) return;
    try {
      const projectId = creatingProject
        ? (
            await createProject.mutateAsync({
              name: projectName.trim(),
              slug: slugify(projectName),
            })
          ).id
        : chosen;
      const monitor = await createMonitor.mutateAsync({
        projectId,
        ...settingsPayload(form),
        channels: channelsPayload(form),
      });
      toast.info(`Monitor “${monitor.name}” created. Its first check runs shortly.`);
      void navigate(`/monitors/${monitor.id}`);
    } catch {
      // The mutation's error is rendered by the form.
    }
  };

  const projectField = (
    <div className="grid gap-4 sm:grid-cols-2">
      <SelectField
        label="Project"
        value={chosen}
        onChange={(event) => {
          setProjectChoice(event.target.value);
        }}
        options={[
          ...projects.data.map((project) => ({ value: project.id, label: project.name })),
          { value: NEW_PROJECT, label: "New project…" },
        ]}
      />
      {creatingProject && (
        <TextField
          label="Project name"
          hint="Groups monitors on the overview and on status pages."
          value={projectName}
          error={projectError}
          onChange={(event) => {
            setProjectName(event.target.value);
          }}
        />
      )}
    </div>
  );

  return (
    <>
      <PageHeader
        title="New monitor"
        description="Enter a URL to watch. Sentinel tells you when it goes down and when it's back."
      />
      <div className="max-w-2xl">
        <MonitorForm
          initial={{
            ...EMPTY_FORM,
            channels: Object.fromEntries(
              channels.data
                .filter((channel) => channel.enabled)
                .map((channel) => [channel.id, "degraded" as const]),
            ),
          }}
          channels={channels.data}
          projectField={projectField}
          submitLabel="Create monitor"
          pendingLabel="Creating…"
          submitting={createProject.isPending || createMonitor.isPending}
          submitError={createProject.error ?? createMonitor.error}
          onSubmit={(form) => void submit(form)}
          onCancel={() => void navigate(-1)}
        />
      </div>
    </>
  );
}
