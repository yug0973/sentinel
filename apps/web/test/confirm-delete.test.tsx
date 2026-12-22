import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDelete } from "../src/components/Dialog.js";

describe("<ConfirmDelete>", () => {
  const props = {
    onClose: vi.fn(),
    what: "monitor",
    name: "Shop API",
    consequence: "Its history is deleted.",
    pending: false,
    error: null,
  };

  it("enables delete only once the name is typed exactly", async () => {
    const onConfirm = vi.fn();
    render(<ConfirmDelete {...props} open onConfirm={onConfirm} />);
    const button = screen.getByRole("button", { name: "Delete monitor" });
    expect(button).toBeDisabled();
    const input = screen.getByLabelText(/to confirm/);
    await userEvent.type(input, "shop api");
    expect(button).toBeDisabled();
    await userEvent.clear(input);
    await userEvent.type(input, "Shop API{Enter}");
    expect(button).toBeEnabled();
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("starts empty every time it opens", async () => {
    const { rerender } = render(<ConfirmDelete {...props} open onConfirm={vi.fn()} />);
    await userEvent.type(screen.getByLabelText(/to confirm/), "Shop API");
    rerender(<ConfirmDelete {...props} open={false} onConfirm={vi.fn()} />);
    rerender(<ConfirmDelete {...props} open onConfirm={vi.fn()} />);
    expect(screen.getByLabelText(/to confirm/)).toHaveValue("");
  });

  it("shows a failed deletion's reason", () => {
    render(<ConfirmDelete {...props} open error={new Error("Network down")} onConfirm={vi.fn()} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Network down");
  });
});
