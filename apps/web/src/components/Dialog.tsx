/**
 * Modal dialogs on the native <dialog> element, which traps focus, closes on
 * Escape and returns focus to the opener. ConfirmDelete asks for the item's
 * name to be typed before a destructive action (§9.2).
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { errorMessage } from "../api/client.js";

export function Dialog({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      className="panel m-auto w-[min(32rem,calc(100vw-2rem))] p-0 text-ink backdrop:bg-black/60"
    >
      {open && (
        <div className="p-5">
          <h2 id={titleId} className="mb-3 text-lg font-semibold">
            {title}
          </h2>
          {children}
        </div>
      )}
    </dialog>
  );
}

interface ConfirmDeleteProps {
  open: boolean;
  onClose: () => void;
  /** "monitor", "channel", "status page". */
  what: string;
  /** The name to type. */
  name: string;
  consequence: string;
  onConfirm: () => void;
  pending: boolean;
  error: unknown;
}

export function ConfirmDelete(props: ConfirmDeleteProps) {
  // Dialog mounts its content only while open, so the typed name resets on every opening.
  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      title={`Delete ${props.what} “${props.name}”`}
    >
      <ConfirmDeleteForm {...props} />
    </Dialog>
  );
}

function ConfirmDeleteForm({
  onClose,
  what,
  name,
  consequence,
  onConfirm,
  pending,
  error,
}: ConfirmDeleteProps) {
  const [typed, setTyped] = useState("");
  const inputId = useId();
  const matches = typed.trim() === name;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (matches) onConfirm();
      }}
      className="flex flex-col gap-4"
    >
      <p className="text-muted">{consequence} This cannot be undone.</p>
      <div className="flex flex-col gap-1">
        <label htmlFor={inputId} className="text-sm font-medium">
          Type <strong className="font-semibold text-ink">{name}</strong> to confirm
        </label>
        <input
          id={inputId}
          className="input"
          value={typed}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setTyped(event.target.value);
          }}
        />
      </div>
      {error !== null && error !== undefined && (
        <p role="alert" className="text-sm text-down">
          {errorMessage(error)}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="btn btn-danger" disabled={!matches || pending}>
          {pending ? "Deleting…" : `Delete ${what}`}
        </button>
      </div>
    </form>
  );
}
