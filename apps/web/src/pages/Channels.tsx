/**
 * /channels (§9.1): where notifications go. Secrets are write-only (§11.2):
 * the list shows masked values, and editing a channel's destination means
 * entering a replacement. Each channel has a test send and its recent
 * delivery history, failures first in mind.
 */
import type { Channel } from "@sentinel/contract";
import { useState, type SubmitEvent } from "react";
import { ApiError, errorMessage } from "../api/client.js";
import {
  useChannels,
  useDeleteChannel,
  useDeliveries,
  useSaveChannel,
  useTestChannel,
} from "../api/hooks.js";
import { useUser } from "../components/AppShell.js";
import { ConfirmDelete, Dialog } from "../components/Dialog.js";
import { EmptyState, LoadError, Loading, PageHeader, useToast } from "../components/Feedback.js";
import { CheckboxField, SelectField, TextField } from "../components/Field.js";
import { StatusBadge, StatusGlyph } from "../components/Status.js";
import { formatTime } from "../lib/format.js";

type ChannelType = Channel["type"];

const TYPE_LABEL: Record<ChannelType, string> = {
  email: "Email",
  telegram: "Telegram",
  slack: "Slack",
  discord: "Discord",
  webhook: "Webhook",
};

/** The destination fields each type needs, in the order they're asked for. */
const CONFIG_FIELDS: Record<
  ChannelType,
  readonly { key: string; label: string; hint: string; secret: boolean }[]
> = {
  email: [{ key: "toAddress", label: "Send to", hint: "One email address.", secret: false }],
  telegram: [
    {
      key: "botToken",
      label: "Bot token",
      hint: "From @BotFather, such as 123456:ABC…",
      secret: true,
    },
    { key: "chatId", label: "Chat id", hint: "A numeric chat id, or @channelname.", secret: false },
  ],
  slack: [
    {
      key: "url",
      label: "Incoming webhook URL",
      hint: "From your Slack app's Incoming Webhooks page.",
      secret: true,
    },
  ],
  discord: [
    {
      key: "url",
      label: "Webhook URL",
      hint: "Channel settings → Integrations → Webhooks.",
      secret: true,
    },
  ],
  webhook: [
    {
      key: "url",
      label: "URL",
      hint: "Receives a signed JSON POST for each event.",
      secret: false,
    },
    {
      key: "secret",
      label: "Signing secret",
      hint: "At least 16 characters; signs X-Sentinel-Signature.",
      secret: true,
    },
  ],
};

interface ChannelFormState {
  name: string;
  type: ChannelType;
  config: Record<string, string>;
  replaceConfig: boolean;
  escalationIntervalMinutes: string;
  maxEscalations: string;
  quiet: boolean;
  quietTimezone: string;
  quietStart: string;
  quietEnd: string;
  holdCritical: boolean;
}

function initialForm(channel: Channel | null, timezone: string): ChannelFormState {
  return {
    name: channel?.name ?? "",
    type: channel?.type ?? "email",
    config: {},
    replaceConfig: channel === null,
    escalationIntervalMinutes: String(channel?.escalationIntervalMinutes ?? 30),
    maxEscalations: String(channel?.maxEscalations ?? 3),
    quiet: channel?.quietHours !== null && channel?.quietHours !== undefined,
    quietTimezone: channel?.quietHours?.timezone ?? timezone,
    quietStart: channel?.quietHours?.start ?? "22:00",
    quietEnd: channel?.quietHours?.end ?? "07:00",
    holdCritical: channel?.quietHours?.holdCritical ?? false,
  };
}

export function channelPayload(form: ChannelFormState, creating: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    name: form.name.trim(),
    escalationIntervalMinutes: Number(form.escalationIntervalMinutes),
    maxEscalations: Number(form.maxEscalations),
    quietHours: form.quiet
      ? {
          timezone: form.quietTimezone,
          start: form.quietStart,
          end: form.quietEnd,
          holdCritical: form.holdCritical,
        }
      : null,
  };
  if (creating || form.replaceConfig) {
    const config = Object.fromEntries(
      CONFIG_FIELDS[form.type].map((field) => [field.key, (form.config[field.key] ?? "").trim()]),
    );
    body["channel"] = { type: form.type, config };
  }
  return body;
}

function ChannelDialog({
  channel,
  open,
  onClose,
}: {
  channel: Channel | null;
  open: boolean;
  onClose: () => void;
}) {
  const user = useUser();
  const save = useSaveChannel(channel?.id ?? null);
  const toast = useToast();
  const [form, setForm] = useState(() => initialForm(channel, user.timezone));
  const creating = channel === null;
  const set = <K extends keyof ChannelFormState>(key: K, value: ChannelFormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };
  const fieldError = (path: string) =>
    save.error instanceof ApiError ? save.error.fieldError(path) : undefined;

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    save.mutate(channelPayload(form, creating), {
      onSuccess: (saved) => {
        toast.info(
          creating
            ? `Channel “${saved.name}” added. Send a test to check it works.`
            : "Changes saved.",
        );
        onClose();
      },
    });
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={creating ? "Add a channel" : `Edit “${channel.name}”`}
    >
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <TextField
          label="Name"
          hint="How it appears when you link monitors, such as “On-call email”."
          value={form.name}
          error={fieldError("name")}
          onChange={(event) => {
            set("name", event.target.value);
          }}
        />
        {creating ? (
          <SelectField
            label="Type"
            value={form.type}
            onChange={(event) => {
              setForm((current) => ({
                ...current,
                type: event.target.value as ChannelType,
                config: {},
              }));
            }}
            options={Object.entries(TYPE_LABEL).map(([value, label]) => ({ value, label }))}
          />
        ) : (
          <CheckboxField
            label="Replace the destination"
            hint="The current one is stored encrypted and can't be shown. Enter a new one to change it."
            checked={form.replaceConfig}
            onChange={(checked) => {
              set("replaceConfig", checked);
            }}
          />
        )}
        {(creating || form.replaceConfig) &&
          CONFIG_FIELDS[form.type].map((field) => (
            <TextField
              key={field.key}
              label={field.label}
              hint={field.hint}
              type={field.secret ? "password" : "text"}
              autoComplete="off"
              spellCheck={false}
              value={form.config[field.key] ?? ""}
              error={fieldError(`channel.config.${field.key}`)}
              onChange={(event) => {
                set("config", { ...form.config, [field.key]: event.target.value });
              }}
            />
          ))}
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField
            label="Remind every (minutes)"
            type="number"
            min={1}
            max={1440}
            value={form.escalationIntervalMinutes}
            error={fieldError("escalationIntervalMinutes")}
            onChange={(event) => {
              set("escalationIntervalMinutes", event.target.value);
            }}
          />
          <TextField
            label="Reminders at most"
            type="number"
            min={0}
            max={50}
            hint="Until someone acknowledges. 0 for none."
            value={form.maxEscalations}
            error={fieldError("maxEscalations")}
            onChange={(event) => {
              set("maxEscalations", event.target.value);
            }}
          />
        </div>
        <CheckboxField
          label="Quiet hours"
          hint="Hold slowdown notices overnight; they're sent when quiet hours end."
          checked={form.quiet}
          onChange={(checked) => {
            set("quiet", checked);
          }}
        />
        {form.quiet && (
          <div className="grid gap-4 sm:grid-cols-3">
            <TextField
              label="Time zone"
              value={form.quietTimezone}
              error={fieldError("quietHours.timezone")}
              onChange={(event) => {
                set("quietTimezone", event.target.value);
              }}
            />
            <TextField
              label="From"
              type="time"
              value={form.quietStart}
              onChange={(event) => {
                set("quietStart", event.target.value);
              }}
            />
            <TextField
              label="Until"
              type="time"
              value={form.quietEnd}
              onChange={(event) => {
                set("quietEnd", event.target.value);
              }}
            />
            <div className="sm:col-span-3">
              <CheckboxField
                label="Hold outages too"
                hint="Off by default: outages page you even during quiet hours."
                checked={form.holdCritical}
                onChange={(checked) => {
                  set("holdCritical", checked);
                }}
              />
            </div>
          </div>
        )}
        {save.error !== null && (
          <p role="alert" className="text-sm text-down">
            {errorMessage(save.error)}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={save.isPending}>
            {save.isPending ? "Saving…" : creating ? "Add channel" : "Save changes"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function Deliveries({ channelId, timeZone }: { channelId: string; timeZone: string }) {
  const deliveries = useDeliveries(channelId);
  if (deliveries.isPending) return <Loading what="deliveries" />;
  if (deliveries.isError) {
    return <LoadError error={deliveries.error} onRetry={() => void deliveries.refetch()} />;
  }
  if (deliveries.data.length === 0) {
    return <p className="text-sm text-muted">Nothing sent yet.</p>;
  }
  const failed = deliveries.data.filter((delivery) => delivery.status === "failed").length;
  return (
    <>
      <p className="mb-2 text-sm text-muted">
        {failed === 0
          ? "Every recent notification was delivered."
          : `${String(failed)} of the last ${String(deliveries.data.length)} failed.`}
      </p>
      <ul className="flex flex-col gap-1 text-sm">
        {deliveries.data.map((delivery) => (
          <li key={delivery.id} className="flex flex-wrap items-center gap-x-3">
            <StatusGlyph
              tone={
                delivery.status === "delivered"
                  ? "up"
                  : delivery.status === "failed"
                    ? "down"
                    : "nodata"
              }
            />
            <span className="num text-muted">{formatTime(delivery.createdAt, timeZone)}</span>
            <span>
              {delivery.status === "failed"
                ? `Failed after ${String(delivery.attempts)} attempts: ${delivery.lastError ?? "no detail"}`
                : `${delivery.eventType.replace("_", " ")}, ${delivery.status}`}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

function ChannelRow({
  channel,
  onEdit,
  onDelete,
}: {
  channel: Channel;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const user = useUser();
  const test = useTestChannel();
  const toast = useToast();
  const [showHistory, setShowHistory] = useState(false);
  const health =
    channel.lastTestError !== null
      ? { tone: "down" as const, label: "Last test failed" }
      : channel.verifiedAt !== null
        ? { tone: "up" as const, label: "Verified" }
        : { tone: "nodata" as const, label: "Not tested yet" };

  return (
    <li className="px-4 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-semibold">
            {channel.name}
            <span className="ml-2 text-sm font-normal text-muted">{TYPE_LABEL[channel.type]}</span>
            {!channel.enabled && (
              <span className="ml-2 text-sm font-normal text-muted">(disabled)</span>
            )}
          </h2>
          <p className="truncate text-sm text-muted">{Object.values(channel.config).join(", ")}</p>
          <div className="mt-1 text-sm">
            <StatusBadge tone={health.tone} label={health.label} />
            {channel.lastTestError !== null && <p className="text-down">{channel.lastTestError}</p>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn"
            disabled={test.isPending}
            onClick={() => {
              test.mutate(channel.id, {
                onSuccess: () => {
                  toast.info("Test sent. Its result shows here within a minute.");
                },
                onError: toast.error,
              });
            }}
          >
            {test.isPending ? "Sending…" : "Send test"}
          </button>
          <button type="button" className="btn" onClick={onEdit}>
            Edit
          </button>
          <button type="button" className="btn btn-danger" onClick={onDelete}>
            Delete
          </button>
        </div>
      </div>
      <button
        type="button"
        className="mt-2 text-sm text-accent hover:underline"
        aria-expanded={showHistory}
        onClick={() => {
          setShowHistory((current) => !current);
        }}
      >
        {showHistory ? "Hide delivery history" : "Show delivery history"}
      </button>
      {showHistory && (
        <div className="mt-2">
          <Deliveries channelId={channel.id} timeZone={user.timezone} />
        </div>
      )}
    </li>
  );
}

export function ChannelsPage() {
  const channels = useChannels();
  const remove = useDeleteChannel();
  const toast = useToast();
  const [editing, setEditing] = useState<{ channel: Channel | null; key: number } | null>(null);
  const [deleting, setDeleting] = useState<Channel | null>(null);
  const openCreate = () => {
    setEditing({ channel: null, key: Date.now() });
  };
  const add = (
    <button type="button" className="btn btn-primary" onClick={openCreate}>
      Add channel
    </button>
  );

  return (
    <>
      <PageHeader
        title="Channels"
        description="Where incident notifications go. Link channels to monitors on each monitor's form."
        actions={add}
      />
      {channels.isPending ? (
        <Loading what="channels" />
      ) : channels.isError ? (
        <LoadError error={channels.error} onRetry={() => void channels.refetch()} />
      ) : channels.data.length === 0 ? (
        <EmptyState title="No one will hear about outages yet" action={add}>
          Add an email address, a Telegram or Slack chat, or a webhook. Then link it to your
          monitors and send a test to make sure it arrives.
        </EmptyState>
      ) : (
        <ul className="panel divide-y divide-line">
          {channels.data.map((channel) => (
            <ChannelRow
              key={channel.id}
              channel={channel}
              onEdit={() => {
                setEditing({ channel, key: Date.now() });
              }}
              onDelete={() => {
                remove.reset();
                setDeleting(channel);
              }}
            />
          ))}
        </ul>
      )}
      {editing !== null && (
        <ChannelDialog
          key={editing.key}
          channel={editing.channel}
          open
          onClose={() => {
            setEditing(null);
          }}
        />
      )}
      <ConfirmDelete
        open={deleting !== null}
        onClose={() => {
          setDeleting(null);
        }}
        what="channel"
        name={deleting?.name ?? ""}
        consequence="Monitors linked to it stop notifying it, and its delivery history is removed."
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => {
          if (deleting === null) return;
          remove.mutate(deleting.id, {
            onSuccess: () => {
              toast.info(`Channel “${deleting.name}” deleted.`);
              setDeleting(null);
            },
          });
        }}
      />
    </>
  );
}
