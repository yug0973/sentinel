import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import {
  EMPTY_FORM,
  MonitorForm,
  intervalOptions,
  parseHeaders,
  settingsPayload,
  suggestName,
  validateForm,
  type MonitorFormState,
} from "../src/components/MonitorForm.js";

const form = (patch: Partial<MonitorFormState>): MonitorFormState => ({
  ...EMPTY_FORM,
  name: "Shop",
  target: "https://shop.example.com/health",
  ...patch,
});

describe("parseHeaders", () => {
  it("reads one header per line and skips blank lines", () => {
    expect(parseHeaders("Accept: text/html\n\nX-Token:  abc:def ")).toEqual({
      headers: { Accept: "text/html", "X-Token": "abc:def" },
      bad: null,
    });
  });

  it("reports the first malformed line", () => {
    expect(parseHeaders("Accept: */*\nnot a header").bad).toBe(2);
    expect(parseHeaders(": value").bad).toBe(1);
  });
});

describe("settingsPayload", () => {
  it("turns form strings into the API's types", () => {
    const payload = settingsPayload(
      form({ expectedStatusCodes: "200, 204 301", degradedLatencyMs: "800", headers: "A: b" }),
    );
    expect(payload).toMatchObject({
      expectedStatusCodes: [200, 204, 301],
      degradedLatencyMs: 800,
      intervalSeconds: 60,
      headers: { A: "b" },
      body: null,
      keyword: null,
      keywordMatch: null,
    });
  });

  it("drops HTTP-only settings for TCP checks", () => {
    const payload = settingsPayload(
      form({ type: "tcp", target: "db.example.com:5432", headers: "A: b", method: "POST" }),
    );
    expect(payload).toMatchObject({ method: "GET", headers: {}, expectedStatusCodes: [200] });
  });
});

describe("validateForm", () => {
  it("accepts a complete HTTP monitor", () => {
    expect(validateForm(form({}))).toEqual({});
  });

  it("asks for what's missing, in words", () => {
    const errors = validateForm(form({ name: " ", target: "", type: "keyword" }));
    expect(errors["name"]).toMatch(/name/i);
    expect(errors["target"]).toBe("Enter what to check.");
    expect(errors["keyword"]).toMatch(/text to look for/);
  });

  it("applies the contract's limits", () => {
    const errors = validateForm(form({ intervalSeconds: "5", expectedStatusCodes: "200, 999" }));
    expect(errors["intervalSeconds"]).toBeDefined();
    expect(errors["expectedStatusCodes"]).toBeDefined();
  });

  it("reports malformed headers by line", () => {
    expect(validateForm(form({ headers: "oops" }))["headers"]).toBe(
      'Line 1 needs the form "Name: value".',
    );
  });
});

describe("suggestName", () => {
  it("takes the host from a URL, a bare host or a host and port", () => {
    expect(suggestName("https://www.Shop.example.com/health?x=1")).toBe("shop.example.com");
    expect(suggestName("db.example.com:5432")).toBe("db.example.com");
  });

  it("suggests nothing until there is a host", () => {
    expect(suggestName("")).toBe("");
    expect(suggestName("https://")).toBe("");
    expect(suggestName("not a url")).toBe("");
  });
});

describe("intervalOptions", () => {
  it("keeps an interval set through the API selectable, in order", () => {
    expect(intervalOptions("60").map((option) => option.label)).not.toContain("90 seconds");
    const values = intervalOptions("90").map((option) => Number(option.value));
    expect(values).toContain(90);
    expect(values).toEqual([...values].sort((a, b) => a - b));
  });
});

describe("<MonitorForm>", () => {
  const renderForm = (onSubmit: (state: MonitorFormState) => void) =>
    render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <MonitorForm
            initial={EMPTY_FORM}
            channels={[]}
            submitLabel="Create monitor"
            pendingLabel="Creating…"
            submitting={false}
            submitError={null}
            onSubmit={onSubmit}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

  it("shows errors on submit and doesn't send an invalid form", async () => {
    const onSubmit = vi.fn();
    renderForm(onSubmit);
    await userEvent.click(screen.getByRole("button", { name: "Create monitor" }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Name")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Name")).toHaveAccessibleDescription(/name/i);
  });

  it("validates a field once it loses focus", async () => {
    renderForm(vi.fn());
    const url = screen.getByLabelText("URL");
    await userEvent.click(url);
    await userEvent.tab();
    expect(url).toHaveAttribute("aria-invalid", "true");
  });

  it("suggests a name from the URL, and never replaces one that was typed", async () => {
    renderForm(vi.fn());
    const name = screen.getByLabelText("Name");
    await userEvent.type(screen.getByLabelText("URL"), "https://shop.example.com/health");
    expect(name).toHaveValue("shop.example.com");
    await userEvent.tab();
    expect(name).toHaveFocus();
    await userEvent.keyboard("Shop");
    expect(name).toHaveValue("Shop");
    await userEvent.type(screen.getByLabelText("URL"), "/v2");
    expect(name).toHaveValue("Shop");
  });

  it("opens the advanced settings when one of them stops the form", async () => {
    const onSubmit = vi.fn();
    renderForm(onSubmit);
    const timeout = screen.getByLabelText("Timeout (ms)");
    const advanced = timeout.closest("details");
    expect(advanced).not.toHaveAttribute("open");
    await userEvent.type(screen.getByLabelText("URL"), "https://shop.example.com");
    fireEvent.change(timeout, { target: { value: "99999" } });
    await userEvent.click(screen.getByRole("button", { name: "Create monitor" }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(advanced).toHaveAttribute("open");
    expect(timeout).toHaveAttribute("aria-invalid", "true");
  });

  it("submits a valid form", async () => {
    const onSubmit = vi.fn();
    renderForm(onSubmit);
    await userEvent.type(screen.getByLabelText("Name"), "Shop");
    await userEvent.type(screen.getByLabelText("URL"), "https://shop.example.com");
    await userEvent.click(screen.getByRole("button", { name: "Create monitor" }));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Shop", target: "https://shop.example.com" }),
    );
  });
});
