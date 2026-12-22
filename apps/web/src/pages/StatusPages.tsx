/**
 * /status-pages (§9.1): each page's settings, which monitors it shows and in
 * what order, and how to serve it on your own domain.
 */
import type { OverviewMonitor, StatusPage } from "@sentinel/contract";
import { useState, type SubmitEvent } from "react";
import { Link } from "react-router";
import { ApiError, errorMessage } from "../api/client.js";
import {
  useDeleteStatusPage,
  useOverview,
  useProjects,
  useSaveStatusPage,
  useStatusPages,
} from "../api/hooks.js";
import { ConfirmDelete } from "../components/Dialog.js";
import { EmptyState, LoadError, Loading, PageHeader, useToast } from "../components/Feedback.js";
import { CheckboxField, SelectField, TextField } from "../components/Field.js";
import { StatusBadge } from "../components/Status.js";
import { slugify } from "../lib/format.js";

interface Shown {
  monitorId: string;
  displayName: string;
  groupName: string;
}

interface PageFormState {
  projectId: string;
  slug: string;
  title: string;
  description: string;
  customDomain: string;
  published: boolean;
  showUptimePercentage: boolean;
  showLatency: boolean;
  accentColor: string;
  logoUrl: string;
  shown: Shown[];
}

function initialForm(page: StatusPage | null, projectId: string): PageFormState {
  return {
    projectId: page?.projectId ?? projectId,
    slug: page?.slug ?? "",
    title: page?.title ?? "",
    description: page?.description ?? "",
    customDomain: page?.customDomain ?? "",
    published: page?.published ?? false,
    showUptimePercentage: page?.showUptimePercentage ?? true,
    showLatency: page?.showLatency ?? false,
    accentColor: page?.theme.accentColor ?? "",
    logoUrl: page?.theme.logoUrl ?? "",
    shown: [...(page?.monitors ?? [])]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((entry) => ({
        monitorId: entry.monitorId,
        displayName: entry.displayName,
        groupName: entry.groupName ?? "",
      })),
  };
}

export function statusPagePayload(form: PageFormState, creating: boolean): Record<string, unknown> {
  const theme: { accentColor?: string; logoUrl?: string } = {};
  if (form.accentColor.trim() !== "") theme.accentColor = form.accentColor.trim();
  if (form.logoUrl.trim() !== "") theme.logoUrl = form.logoUrl.trim();
  return {
    ...(creating ? { projectId: form.projectId } : {}),
    slug: form.slug.trim(),
    title: form.title.trim(),
    description: form.description,
    customDomain: form.customDomain.trim() === "" ? null : form.customDomain.trim(),
    published: form.published,
    showUptimePercentage: form.showUptimePercentage,
    showLatency: form.showLatency,
    theme,
    monitors: form.shown.map((entry, index) => ({
      monitorId: entry.monitorId,
      displayName: entry.displayName.trim(),
      sortOrder: index,
      groupName: entry.groupName.trim() === "" ? null : entry.groupName.trim(),
    })),
  };
}

function MonitorPicker({
  monitors,
  shown,
  onChange,
}: {
  monitors: readonly OverviewMonitor[];
  shown: Shown[];
  onChange: (shown: Shown[]) => void;
}) {
  const shownIds = new Set(shown.map((entry) => entry.monitorId));
  const hidden = monitors.filter((entry) => !shownIds.has(entry.monitor.id));
  const move = (index: number, by: -1 | 1) => {
    const next = [...shown];
    const [entry] = next.splice(index, 1);
    if (entry === undefined) return;
    next.splice(index + by, 0, entry);
    onChange(next);
  };
  const update = (index: number, patch: Partial<Shown>) => {
    onChange(shown.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)));
  };

  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-1 font-semibold">Monitors on this page</legend>
      {shown.length === 0 && (
        <p className="text-sm text-muted">
          None yet. Add monitors below; visitors see them in this order.
        </p>
      )}
      <ol className="flex flex-col gap-2">
        {shown.map((entry, index) => (
          <li key={entry.monitorId} className="panel grid gap-2 p-3 sm:grid-cols-[1fr_1fr_auto]">
            <TextField
              label="Shown as"
              value={entry.displayName}
              onChange={(event) => {
                update(index, { displayName: event.target.value });
              }}
            />
            <TextField
              label="Group (optional)"
              value={entry.groupName}
              onChange={(event) => {
                update(index, { groupName: event.target.value });
              }}
            />
            <div className="flex items-end gap-1">
              <button
                type="button"
                className="btn px-2"
                aria-label={`Move ${entry.displayName} up`}
                disabled={index === 0}
                onClick={() => {
                  move(index, -1);
                }}
              >
                ↑
              </button>
              <button
                type="button"
                className="btn px-2"
                aria-label={`Move ${entry.displayName} down`}
                disabled={index === shown.length - 1}
                onClick={() => {
                  move(index, 1);
                }}
              >
                ↓
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  onChange(shown.filter((_, i) => i !== index));
                }}
              >
                Remove
              </button>
            </div>
          </li>
        ))}
      </ol>
      {hidden.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {hidden.map((entry) => (
            <button
              key={entry.monitor.id}
              type="button"
              className="btn text-sm"
              onClick={() => {
                onChange([
                  ...shown,
                  { monitorId: entry.monitor.id, displayName: entry.monitor.name, groupName: "" },
                ]);
              }}
            >
              Add {entry.monitor.name}
            </button>
          ))}
        </div>
      )}
    </fieldset>
  );
}

function DnsInstructions({ page }: { page: StatusPage }) {
  if (page.customDomain === null) return null;
  return (
    <div className="panel p-4 text-sm">
      <p className="mb-2">
        <StatusBadge
          tone={page.customDomainVerifiedAt === null ? "nodata" : "up"}
          label={page.customDomainVerifiedAt === null ? "Waiting for DNS" : "Domain verified"}
        />
      </p>
      <p className="mb-2 text-muted">
        At your DNS provider, add this record. Changes can take up to an hour to reach everyone.
      </p>
      <table className="w-full text-left">
        <thead className="text-muted">
          <tr>
            <th scope="col" className="pr-4 font-medium">
              Type
            </th>
            <th scope="col" className="pr-4 font-medium">
              Name
            </th>
            <th scope="col" className="font-medium">
              Value
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td className="pr-4">CNAME</td>
            <td className="pr-4 break-all">{page.customDomain}</td>
            <td className="break-all">{page.dnsTarget}</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function PageEditor({
  page,
  projects,
  monitors,
  onDone,
}: {
  page: StatusPage | null;
  projects: readonly { id: string; name: string }[];
  monitors: readonly OverviewMonitor[];
  onDone: () => void;
}) {
  const creating = page === null;
  const save = useSaveStatusPage(page?.id ?? null);
  const toast = useToast();
  const [form, setForm] = useState(() => initialForm(page, projects[0]?.id ?? ""));
  const [slugEdited, setSlugEdited] = useState(!creating);
  const set = <K extends keyof PageFormState>(key: K, value: PageFormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };
  const fieldError = (path: string) =>
    save.error instanceof ApiError ? save.error.fieldError(path) : undefined;
  const projectMonitors = monitors.filter((entry) => entry.project.id === form.projectId);

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    save.mutate(statusPagePayload(form, creating), {
      onSuccess: (saved) => {
        toast.info(creating ? `Status page “${saved.title}” created.` : "Changes saved.");
        onDone();
      },
    });
  };

  return (
    <form onSubmit={submit} className="panel flex flex-col gap-5 p-5" noValidate>
      <h2 className="text-lg font-semibold">
        {creating ? "New status page" : `Edit “${page.title}”`}
      </h2>
      {creating && projects.length > 1 && (
        <SelectField
          label="Project"
          value={form.projectId}
          onChange={(event) => {
            setForm((current) => ({ ...current, projectId: event.target.value, shown: [] }));
          }}
          options={projects.map((project) => ({ value: project.id, label: project.name }))}
        />
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          label="Title"
          value={form.title}
          error={fieldError("title")}
          onChange={(event) => {
            const title = event.target.value;
            setForm((current) => ({
              ...current,
              title,
              slug: slugEdited ? current.slug : slugify(title),
            }));
          }}
        />
        <TextField
          label="Address"
          hint={page === null ? "Lowercase letters, digits and hyphens." : page.url}
          value={form.slug}
          error={fieldError("slug")}
          spellCheck={false}
          onChange={(event) => {
            setSlugEdited(true);
            set("slug", event.target.value);
          }}
        />
      </div>
      <TextField
        label="Description"
        hint="Optional. Shown under the title."
        value={form.description}
        error={fieldError("description")}
        onChange={(event) => {
          set("description", event.target.value);
        }}
      />
      <MonitorPicker
        monitors={projectMonitors}
        shown={form.shown}
        onChange={(shown) => {
          set("shown", shown);
        }}
      />
      <fieldset className="flex flex-col gap-3">
        <legend className="mb-1 font-semibold">Display</legend>
        <CheckboxField
          label="Show uptime percentages"
          checked={form.showUptimePercentage}
          onChange={(checked) => {
            set("showUptimePercentage", checked);
          }}
        />
        <CheckboxField
          label="Show response times"
          checked={form.showLatency}
          onChange={(checked) => {
            set("showLatency", checked);
          }}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField
            label="Accent colour"
            hint="Optional hex colour, such as #0a7cff."
            value={form.accentColor}
            error={fieldError("theme.accentColor")}
            spellCheck={false}
            onChange={(event) => {
              set("accentColor", event.target.value);
            }}
          />
          <TextField
            label="Logo URL"
            hint="Optional; must be https."
            value={form.logoUrl}
            error={fieldError("theme.logoUrl")}
            spellCheck={false}
            onChange={(event) => {
              set("logoUrl", event.target.value);
            }}
          />
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-3">
        <legend className="mb-1 font-semibold">Your own domain</legend>
        <TextField
          label="Custom domain"
          hint="Optional, such as status.example.com. Save to see the DNS record to add."
          value={form.customDomain}
          error={fieldError("customDomain")}
          spellCheck={false}
          onChange={(event) => {
            set("customDomain", event.target.value);
          }}
        />
        {page?.customDomain === form.customDomain.trim().toLowerCase() && (
          <DnsInstructions page={page} />
        )}
      </fieldset>
      <CheckboxField
        label="Published"
        hint="Unpublished pages are visible only to you."
        checked={form.published}
        onChange={(checked) => {
          set("published", checked);
        }}
      />
      {save.error !== null && (
        <p role="alert" className="text-sm text-down">
          {errorMessage(save.error)}
        </p>
      )}
      <div className="flex gap-2">
        <button type="submit" className="btn btn-primary" disabled={save.isPending}>
          {save.isPending ? "Saving…" : creating ? "Create status page" : "Save changes"}
        </button>
        <button type="button" className="btn" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function StatusPagesPage() {
  const pages = useStatusPages();
  const projects = useProjects();
  const overview = useOverview();
  const remove = useDeleteStatusPage();
  const toast = useToast();
  const [editing, setEditing] = useState<{ page: StatusPage | null; key: number } | null>(null);
  const [deleting, setDeleting] = useState<StatusPage | null>(null);

  const loading = pages.isPending || projects.isPending || overview.isPending;
  const error = pages.error ?? projects.error ?? overview.error;
  const create = (
    <button
      type="button"
      className="btn btn-primary"
      disabled={projects.data?.length === 0}
      onClick={() => {
        setEditing({ page: null, key: Date.now() });
      }}
    >
      New status page
    </button>
  );

  return (
    <>
      <PageHeader
        title="Status pages"
        description="Public pages that show your monitors' health and incidents to your users."
        actions={create}
      />
      {loading ? (
        <Loading what="status pages" />
      ) : error !== null ? (
        <LoadError
          error={error}
          onRetry={() => {
            void pages.refetch();
            void projects.refetch();
            void overview.refetch();
          }}
        />
      ) : (
        <div className="flex flex-col gap-6">
          {editing !== null && (
            <PageEditor
              key={editing.key}
              page={editing.page}
              projects={projects.data ?? []}
              monitors={overview.data?.monitors ?? []}
              onDone={() => {
                setEditing(null);
              }}
            />
          )}
          {(pages.data ?? []).length === 0 && editing === null ? (
            projects.data?.length === 0 ? (
              <EmptyState
                title="Add a monitor first"
                action={
                  <Link to="/monitors/new" className="btn btn-primary">
                    New monitor
                  </Link>
                }
              >
                A status page shows the health of your monitors, so it needs at least one to show.
              </EmptyState>
            ) : (
              <EmptyState title="No status pages yet" action={create}>
                Create a page to tell your users what's working without them having to ask. Choose
                which monitors it shows; incidents and their updates appear on it automatically.
              </EmptyState>
            )
          ) : (
            <ul className="panel divide-y divide-line">
              {(pages.data ?? []).map((page) => (
                <li
                  key={page.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"
                >
                  <div className="min-w-0">
                    <h2 className="font-semibold">{page.title}</h2>
                    <p className="text-sm text-muted">
                      {page.published ? "Published" : "Draft"}, {String(page.monitors.length)}{" "}
                      {page.monitors.length === 1 ? "monitor" : "monitors"}
                    </p>
                    <p className="text-sm break-all text-muted">{page.customDomain ?? page.url}</p>
                  </div>
                  <div className="flex gap-2">
                    {page.published && (
                      <a className="btn" href={page.url} target="_blank" rel="noreferrer">
                        Open page
                      </a>
                    )}
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setEditing({ page, key: Date.now() });
                      }}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => {
                        remove.reset();
                        setDeleting(page);
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <ConfirmDelete
        open={deleting !== null}
        onClose={() => {
          setDeleting(null);
        }}
        what="status page"
        name={deleting?.title ?? ""}
        consequence="Its public address stops working at once."
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => {
          if (deleting === null) return;
          remove.mutate(deleting.id, {
            onSuccess: () => {
              toast.info(`Status page “${deleting.title}” deleted.`);
              setDeleting(null);
            },
          });
        }}
      />
    </>
  );
}
